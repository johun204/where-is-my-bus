import os
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(__file__))  # Vercel은 함수 디렉터리를 sys.path에 안 넣음
from _util import UpstreamError, as_int, fetch, send

# 서울특별시_정류소정보조회 서비스 — arsId 로 그 정류장에 도착 예정인 모든 노선 조회
OP = "stationinfo/getStationByUid"


def _leg(it, n):
    msg = (it.get(f"arrmsg{n}") or "").strip()
    if not msg:
        return None
    vehicle = (it.get(f"plainNo{n}") or "").strip() or None
    return {
        "msg": msg,
        "sec": as_int(it.get(f"traTime{n}")),
        "vehicleNo": vehicle,  # 지도 마커(plainNo)와 이어 붙이는 열쇠
        "lowFloor": it.get(f"busType{n}") == "1",
        "last": it.get(f"isLast{n}") == "1",
    }


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        try:
            self._handle()
        except UpstreamError as e:
            send(self, {"error": "upstream", "detail": str(e)}, ttl=0, status=502)
        except Exception as e:
            send(self, {"error": "server", "detail": repr(e)}, ttl=0, status=500)

    def _handle(self):
        q = parse_qs(urlparse(self.path).query)
        ars = (q.get("arsId", [""])[0] or "").strip()
        if not ars:
            return send(self, {"error": "arsId required"}, ttl=0, status=400)

        # ttl 10초 — 도착예정은 오차가 크고 늦게 갱신되므로 더 늘리면 오히려 나빠진다.
        # (클라이언트는 25초마다 부르고, 받은 뒤 흐른 시간만큼 traTime 에서 빼서 보여준다)
        items = fetch(OP, {"arsId": ars}, ttl=10)
        stop_name = items[0].get("stNm") if items else None

        arrivals = []
        for it in items:
            try:
                if not it.get("rtNm"):
                    continue
                arrivals.append(
                    {
                        "routeNo": it.get("rtNm"),
                        "routeId": it.get("busRouteId"),
                        "routeType": it.get("routeType") or it.get("busRouteType"),
                        "dir": it.get("adirection") or it.get("nxtStn") or None,
                        "arr1": _leg(it, 1),
                        "arr2": _leg(it, 2),
                    }
                )
            except Exception:
                continue  # 불량 아이템만 버린다
        arrivals.sort(
            key=lambda a: (
                a["arr1"]["sec"]
                if a.get("arr1") and a["arr1"].get("sec") is not None
                else 10**9
            )
        )
        send(self, {"arsId": ars, "stopName": stop_name, "arrivals": arrivals}, ttl=10)

    def do_OPTIONS(self):
        send(self, {}, ttl=0)
