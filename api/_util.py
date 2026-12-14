import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

# 서울시 버스운행정보(TOPIS) 공유서비스. 공공데이터포털에서 아래 두 서비스를 각각 활용신청:
#   - 서울특별시_버스위치정보조회 서비스 (buspos/*)
#   - 서울특별시_노선정보조회 서비스   (busRouteInfo/*)
BASE = "http://ws.bus.go.kr/api/rest"

# ponytail: 람다 프로세스 메모리 캐시. 콜드스타트 시 비워짐 →
#           응답의 s-maxage 헤더로 Vercel CDN 캐시를 병행해 중복 호출을 한 번 더 막는다.
#           공공데이터 일일 한도(1,000건)를 지키는 1차 방어선이므로 만료분을 정리해
#           웜 람다에서 routeId×arsId 조합만큼 무한히 자라지 않게 한다.
_cache: "dict[str, tuple[float, list]]" = {}
_CACHE_MAX = 400
RETRY_BACKOFF_S = 0.2  # 서울 API 는 간헐 5xx/타임아웃이 흔하다 — 1회만 짧게 재시도
STALE_IF_ERROR_S = 2  # 장애 중 만료 캐시를 이만큼만 다시 쓴다(폭주 방지)


class UpstreamError(Exception):
    """서울시 버스 API 호출 실패 (인증키 미등록, 트래픽 초과, 응답 형식 이상 등)."""


def as_int(v, default=None):
    """'12' → 12. 숫자가 아니면 default. (아이템 하나가 이상해도 응답 전체를 죽이지 않게)"""
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return default


def as_float(v, default=None):
    try:
        f = float(str(v).strip())
    except (TypeError, ValueError):
        return default
    return f if math.isfinite(f) else default


def _get(url: str) -> str:
    try:
        with urllib.request.urlopen(url, timeout=8) as r:
            return r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:300]
        except Exception:
            pass
        raise UpstreamError(f"HTTP {e.code}: {detail or e.reason}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise UpstreamError(str(e)) from e


def _prune(now: float) -> None:
    if len(_cache) <= _CACHE_MAX:
        return
    for k in [k for k, (exp, _) in _cache.items() if exp <= now]:
        _cache.pop(k, None)
    while len(_cache) > _CACHE_MAX:  # 만료가 없어도 오래된 것부터 (dict 는 삽입 순서)
        _cache.pop(next(iter(_cache)), None)


def fetch(path: str, params: dict, ttl: int = 10) -> list:
    """ws.bus.go.kr REST 호출 → <itemList> 목록을 dict 리스트로. ttl 이내 재요청은 캐시."""
    raw_key = os.environ.get("DATA_GO_KR_KEY")
    if not raw_key:
        raise UpstreamError("DATA_GO_KR_KEY 환경변수가 설정되지 않았습니다 (Vercel Project Settings → Environment Variables)")
    key = urllib.parse.unquote(raw_key)  # Encoding/Decoding 키 모두 허용
    qs = urllib.parse.urlencode({**params, "serviceKey": key})
    url = f"{BASE}/{path}?{qs}"

    now = time.time()
    hit = _cache.get(url)
    if hit and hit[0] > now:
        return hit[1]
    stale = hit[1] if hit else None

    # 전송 실패만 1회 재시도한다. (인증·형식 오류까지 재시도하면 한도만 두 배로 쓴다)
    try:
        body = _get(url)
    except UpstreamError:
        try:
            time.sleep(RETRY_BACKOFF_S)
            body = _get(url)
        except UpstreamError as e:
            if stale is not None:
                # 두 번 다 실패 — 만료 캐시라도 있으면 지도가 통째로 비지 않게 잠깐 재사용
                _cache[url] = (now + STALE_IF_ERROR_S, stale)
                return stale
            raise e

    items = _parse(body)
    _cache[url] = (now + ttl, items)
    _prune(now)
    return items


def _parse(body: str) -> list:
    text = body.lstrip()
    if text.startswith("{"):  # 미등록 키 등은 JSON 에러로 옴
        try:
            j = json.loads(text)
        except ValueError:
            raise UpstreamError(text[:200])
        raise UpstreamError(j.get("message") or j.get("msg") or text[:200])

    try:
        root = ET.fromstring(body)
    except ET.ParseError as e:
        raise UpstreamError(f"XML parse: {e}; body={text[:200]}")

    def find(name):  # 네임스페이스 무시
        for el in root.iter():
            if el.tag.rsplit("}", 1)[-1] == name:
                return el.text
        return None

    cd = find("headerCd")
    if cd not in (None, "0"):
        msg = find("headerMsg") or ""
        if cd == "4" or "결과가 없" in msg:  # 조건에 맞는 데이터 없음 = 정상 빈 응답
            return []
        raise UpstreamError(msg or f"headerCd={cd}")
    rc = find("returnReasonCode")
    if rc not in (None, "00"):
        raise UpstreamError(find("returnAuthMsg") or f"reasonCode={rc}")

    items = []
    for el in root.iter():
        if el.tag.rsplit("}", 1)[-1] == "itemList":
            items.append(
                {c.tag.rsplit("}", 1)[-1]: (c.text or "") for c in el}
            )
    return items


def send(handler, payload: dict, ttl: int = 10, status: int = 200) -> None:
    out = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    # ttl>0: 엣지에서 ttl초 신선 + ttl초 stale 허용. ttl<=0(에러 등): 캐시 안 함.
    cache = f"s-maxage={ttl}, stale-while-revalidate={ttl}" if ttl > 0 else "no-store"
    try:
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json; charset=utf-8")
        handler.send_header("Cache-Control", cache)
        handler.send_header("Access-Control-Allow-Origin", "*")
        if status >= 500:
            handler.send_header("Retry-After", "3")  # 클라이언트가 즉시 재시도하지 않게
        handler.end_headers()
        handler.wfile.write(out)
    except (BrokenPipeError, ConnectionResetError):
        pass  # 클라이언트가 먼저 끊어도 함수 전체가 터지지 않게
