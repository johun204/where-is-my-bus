"""_util 공통부 + api 핸들러 아이템 단위 예외 처리 자체 검증
프레임워크 없이: cd api && python3 _util_test.py
"""
import importlib.util
import os
import pathlib

import _util

OK_XML = """<?xml version="1.0" encoding="UTF-8"?>
<ServiceResult>
  <msgHeader><headerCd>0</headerCd><headerMsg>정상</headerMsg></msgHeader>
  <msgBody>
    <itemList><gpsX>127.1</gpsX><gpsY>37.5</gpsY><plainNo>서울70사1234</plainNo><sectOrd>12</sectOrd></itemList>
    <itemList><gpsX>127.2</gpsX><gpsY>37.6</gpsY><plainNo>서울70사5678</plainNo><sectOrd>20</sectOrd></itemList>
  </msgBody>
</ServiceResult>"""

ERR_XML = """<ServiceResult><msgHeader><headerCd>7</headerCd>
<headerMsg>인증키가 유효하지 않습니다</headerMsg></msgHeader></ServiceResult>"""

items = _util._parse(OK_XML)
assert len(items) == 2, items
assert items[0]["gpsX"] == "127.1" and items[0]["plainNo"] == "서울70사1234", items[0]
assert items[1]["sectOrd"] == "20", items[1]

for bad in (ERR_XML, '{"error":"Unauthorized","message":"등록되지 않은 서비스키"}'):
    try:
        _util._parse(bad)
        raise AssertionError("should have raised UpstreamError")
    except _util.UpstreamError:
        pass

# headerCd=4 / "결과가 없습니다" 는 에러가 아니라 빈 목록
NO_RESULT = ("<ServiceResult><msgHeader><headerCd>4</headerCd>"
             "<headerMsg>결과가 없습니다.</headerMsg></msgHeader></ServiceResult>")
assert _util._parse(NO_RESULT) == [], "headerCd=4 → []"

# ── 숫자 변환: 비수치 문자열·빈 값·NaN 은 default (핸들러가 500 으로 죽지 않게)
assert _util.as_int(" 12 ") == 12
assert _util.as_int("12.7") is None, "소수점 문자열은 int 아님"
assert _util.as_int(None) is None and _util.as_int("") is None
assert _util.as_float("37.5") == 37.5
assert _util.as_float("nan") is None and _util.as_float("abc") is None
assert _util.as_float(None, 0.0) == 0.0

# ── 전송 실패는 1회만 재시도하고, 그 뒤 만료 캐시가 있으면 그걸로 버틴다
os.environ.setdefault("DATA_GO_KR_KEY", "TEST_KEY")
_util._cache.clear()
_util._get = lambda url: OK_XML
first = _util.fetch("buspos/getBusPosByRtid", {"busRouteId": "1"}, ttl=0)
assert len(first) == 2, first
assert _util._cache, "캐시에 저장됨"

calls = {"n": 0}


def boom(url):
    calls["n"] += 1
    raise _util.UpstreamError("timeout")


_util._get = boom
stale = _util.fetch("buspos/getBusPosByRtid", {"busRouteId": "1"}, ttl=0)
assert calls["n"] == 2, f"전송 실패는 1회 재시도(총 2회): {calls['n']}"
assert stale == first, "장애 중에는 만료 캐시를 그대로 쓴다"

# 캐시가 아예 없으면 그대로 실패 (500 이 아니라 502 로 나가야 한다)
try:
    _util.fetch("buspos/getBusPosByRtid", {"busRouteId": "404"}, ttl=0)
    raise AssertionError("should have raised UpstreamError")
except _util.UpstreamError:
    pass
assert calls["n"] == 4, f"재시도는 매 호출 2회: {calls['n']}"

# 인증·형식 오류는 재시도하지 않는다(한도만 두 배로 쓰지 않게)
calls["n"] = 0


def err_body(url):
    calls["n"] += 1
    return ERR_XML


_util._get = err_body
try:
    _util.fetch("buspos/getBusPosByRtid", {"busRouteId": "2"}, ttl=0)
    raise AssertionError("should have raised UpstreamError")
except _util.UpstreamError:
    pass
assert calls["n"] == 1, f"파싱 오류는 재시도 없음: {calls['n']}"

# ── 캐시 정리: 상한을 넘으면 만료분부터 지운다
_util._cache.clear()
for i in range(_util._CACHE_MAX + 50):
    _util._cache[f"k{i}"] = (0, [])
_util._prune(10**9)
assert len(_util._cache) <= _util._CACHE_MAX, len(_util._cache)


# ── 핸들러: 아이템 하나가 이상해도 응답 전체가 죽지 않는다
class _W:
    def __init__(self):
        self.buf = b""

    def write(self, b):
        self.buf += b


class FakeHandler:
    def __init__(self, path="/"):
        self.path = path
        self.status = None
        self.headers = {}
        self.wfile = _W()

    def send_response(self, status):
        self.status = status

    def send_header(self, k, v):
        self.headers[k] = v

    def end_headers(self):
        pass


def load(name):
    p = pathlib.Path(__file__).parent / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), p)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


bp = load("bus-position")
bp.fetch = lambda *a, **k: [
    {"gpsX": "127.1", "gpsY": "37.5", "plainNo": "서울70사1234", "sectOrd": "12",
     "sectDist": "0.1", "fullSectDist": "0.4", "dataTm": "20261215073000", "stopFlag": "0",
     "busType": "0", "congetion": "4"},
    {"gpsX": "127.2", "gpsY": "abc", "plainNo": "서울70사9999"},  # 좌표가 비수치
    {"gpsX": "0", "gpsY": "0", "plainNo": "서울70사0000"},  # 좌표 없음
    {"gpsX": "127.3", "gpsY": "37.7"},  # 차량번호 없음
]
h = FakeHandler("/api/bus-position?routeId=100100001")
bp.handler._handle(h)
assert h.status == 200, h.status
out = __import__("json").loads(h.wfile.buf.decode())
assert len(out["buses"]) == 1, out
assert out["buses"][0]["vehicleNo"] == "서울70사1234", out
assert out["buses"][0]["congestion"] == 4 and out["buses"][0]["lowFloor"] is False

h = FakeHandler("/api/bus-position")
bp.handler._handle(h)
assert h.status == 400, h.status

rt = load("route")
rt.fetch = lambda path, *a, **k: (
    [{"seq": "2", "stationNm": "B", "arsId": "02", "gpsX": "127.2", "gpsY": "37.6"},
     {"seq": "1", "stationNm": "A", "arsId": "01", "gpsX": "127.1", "gpsY": "37.5"},
     {"seq": "x", "stationNm": "C", "gpsX": "127.3", "gpsY": "37.7"},  # 순번 불량
     {"seq": "3", "stationNm": "D", "gpsX": "bad", "gpsY": "37.8"}]  # 좌표 불량
    if path == "busRouteInfo/getStaionByRoute"
    else [{"no": "2", "gpsX": "127.2", "gpsY": "37.6"},
          {"no": "1", "gpsX": "127.1", "gpsY": "37.5"},
          {"no": "3", "gpsX": "x", "gpsY": "y"}]
)
h = FakeHandler("/api/route?routeId=100100001")
rt.handler._handle(h)
assert h.status == 200, h.status
out = __import__("json").loads(h.wfile.buf.decode())
assert [s["ord"] for s in out["stops"]] == [1, 2], out["stops"]
assert out["path"] == [[127.1, 37.5], [127.2, 37.6]], out["path"]

a = load("arrivals")
a.fetch = lambda *x, **k: [
    {"rtNm": "273", "busRouteId": "1", "traTime1": "120", "arrmsg1": "2분후",
     "plainNo1": "서울70사1234", "traTime2": "x"},
    {"rtNm": "", "busRouteId": "2"},
    {"rtNm": "7016", "busRouteId": "3", "traTime1": "30", "arrmsg1": "곧 도착"},
]
h = FakeHandler("/api/arrivals?arsId=01123")
a.handler._handle(h)
assert h.status == 200, h.status
out = __import__("json").loads(h.wfile.buf.decode())
assert [x["routeNo"] for x in out["arrivals"]] == ["7016", "273"], out
assert out["arrivals"][1]["arr1"]["vehicleNo"] == "서울70사1234"
assert out["arrivals"][1]["arr2"] is None, "traTime 이 비수치인 2번째 도착은 버린다"

# 5xx 응답에는 Retry-After 를 붙인다(클라이언트 즉시 재시도 방지)
h = FakeHandler()
_util.send(h, {"error": "upstream"}, ttl=0, status=502)
assert h.status == 502 and h.headers.get("Retry-After") == "3", h.headers
assert h.headers.get("Cache-Control") == "no-store"

print("_util._parse OK")
