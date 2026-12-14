import os
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(__file__))  # Vercel은 함수 디렉터리에 sys.path를 넣지 않음
from _util import UpstreamError, as_float, as_int, fetch, send


def _stop(it):
    """itemList 하나 → 정류장 dict. 좌표·순번이 성하지 않으면 None."""
    lat = as_float(it.get("gpsY"))
    lng = as_float(it.get("gpsX"))
    ord_ = as_int(it.get("seq"))
    if lat is None or lng is None or lat == 0 or lng == 0 or ord_ is None:
        return None
    return {
        "ord": ord_,
        "name": it.get("stationNm"),
        "arsId": (it.get("arsId") or "").strip() or None,
        "lat": lat,
        "lng": lng,
    }


def _shape_point(it):
    """노선 형상(getRoutePath) 점 → [lng, lat]."""
    lat = as_float(it.get("gpsY"))
    lng = as_float(it.get("gpsX"))
    if lat is None or lng is None or lat == 0 or lng == 0:
        return None
    return (as_int(it.get("no"), 0) or 0, [lng, lat])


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
        route_no = q.get("routeNo", [""])[0]
        route_id = q.get("routeId", [""])[0]

        if route_no:  # 노선 번호/명 검색
            items = fetch(
                "busRouteInfo/getBusRouteList", {"strSrch": route_no}, ttl=600
            )
            results = []
            for it in items:
                try:
                    if not it.get("busRouteId"):
                        continue
                    results.append(
                        {
                            "routeId": it["busRouteId"],
                            "routeNo": it.get("busRouteNm"),
                            "routeTp": it.get("routeType"),
                            "start": it.get("stStationNm"),
                            "end": it.get("edStationNm"),
                        }
                    )
                except Exception:
                    continue  # 불량 아이템만 버린다
            return send(self, {"results": results}, ttl=600)

        if route_id:  # 정류장 점마커(getStaionByRoute) + 도로 형상 Polyline(getRoutePath)
            stop_items = fetch(
                "busRouteInfo/getStaionByRoute", {"busRouteId": route_id}, ttl=86400
            )
            stops = []
            for it in stop_items:
                try:
                    s = _stop(it)
                except Exception:
                    continue
                if s:
                    stops.append(s)
            stops.sort(key=lambda s: s["ord"])

            # 도로를 따라가는 실제 노선 형상. 실패하면 정류장 잇기로 폴백.
            try:
                shape = fetch(
                    "busRouteInfo/getRoutePath", {"busRouteId": route_id}, ttl=86400
                )
            except UpstreamError:
                shape = []
            path = []
            for it in shape:
                try:
                    p = _shape_point(it)
                except Exception:
                    continue
                if p:
                    path.append(p)
            path = [pt for _, pt in sorted(path, key=lambda x: x[0])]
            if not path:
                path = [[s["lng"], s["lat"]] for s in stops]

            return send(
                self,
                {"routeId": route_id, "stops": stops, "path": path},  # path: [lng, lat]
                ttl=86400,
            )

        send(self, {"error": "routeNo or routeId required"}, ttl=0, status=400)

    def do_OPTIONS(self):
        send(self, {}, ttl=0)
