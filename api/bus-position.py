import os
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(__file__))  # Vercel은 함수 디렉터리를 sys.path에 안 넣음
from _util import UpstreamError, as_float, as_int, fetch, send


def _bus(it):
    """itemList 하나 → 버스 dict. 좌표가 없거나 숫자가 아니면 None.

    (예전에는 float(it["gpsY"]) 가 비수치 문자열 하나에 걸려 응답 전체가 500 이 됐다.
     아이템 단위로 걸러서 불량 버스 한 대 때문에 지도가 비지 않게 한다.)
    """
    lat = as_float(it.get("gpsY"))
    lng = as_float(it.get("gpsX"))
    if lat is None or lng is None or lat == 0 or lng == 0:
        return None
    vehicle_no = (it.get("plainNo") or "").strip() or (it.get("vehId") or "").strip() or None
    if not vehicle_no:
        return None
    return {
        "vehicleNo": vehicle_no,
        "vehId": (it.get("vehId") or "").strip() or None,
        "lat": lat,
        "lng": lng,
        "sectOrd": as_int(it.get("sectOrd")),  # 현재 구간 순번 (1-based)
        "sectDist": as_float(it.get("sectDist")),  # 현 구간에서 이동한 거리(km)
        "fullSectDist": as_float(it.get("fullSectDist")),  # 현 구간 전체 길이(km)
        "dataTm": (it.get("dataTm") or "").strip() or None,  # 위치 갱신시각 yyyyMMddHHmmss (KST)
        "stopFlag": as_int(it.get("stopFlag")),  # 1이면 정류소 도착/정차 상태
        "nextStTm": as_int(it.get("nextStTm")),  # 다음 정류소까지 예상 소요(초, 이 endpoint 는 부정확)
        "lowFloor": it.get("busType") == "1",
        "congestion": as_int(it.get("congetion")),  # API 스펙상 철자 그대로
    }


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            self._handle()
        except UpstreamError as e:
            send(self, {"error": "upstream", "detail": str(e)}, ttl=0, status=502)
        except Exception as e:  # 어떤 예외도 FUNCTION_INVOCATION_FAILED 대신 읽을 수 있는 응답으로
            send(self, {"error": "server", "detail": repr(e)}, ttl=0, status=500)

    def _handle(self):
        q = parse_qs(urlparse(self.path).query)
        route_id = q.get("routeId", [""])[0]  # 서울 busRouteId
        if not route_id:
            return send(self, {"error": "routeId required"}, ttl=0, status=400)

        # ttl 4초: 위치 정보 자체가 5초 주기로 갱신되므로 그보다 짧은 캐시는 의미가 없고,
        # 일일 호출 한도(1,000건)를 지키는 데 가장 효과가 큰 값이다.
        items = fetch("buspos/getBusPosByRtid", {"busRouteId": route_id}, ttl=4)

        buses = []
        for it in items:
            try:
                b = _bus(it)
            except Exception:
                continue  # 불량 아이템만 버린다
            if b:
                buses.append(b)
        send(self, {"routeId": route_id, "buses": buses}, ttl=4)

    def do_OPTIONS(self):
        send(self, {}, ttl=0)
