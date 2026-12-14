import os
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(__file__))  # Vercel은 함수 디렉터리를 sys.path에 안 넣음
from _util import UpstreamError, as_float, fetch, send

# 서울특별시_정류소정보조회 서비스 — 좌표 반경 내 정류장 (stationinfo/getStationByPos)
OP = "stationinfo/getStationByPos"
MAX_RADIUS = 1000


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
        lat = as_float(q.get("lat", [""])[0])
        lng = as_float(q.get("lng", [""])[0])
        if lat is None or lng is None:
            return send(self, {"error": "lat/lng required"}, ttl=0, status=400)
        r = as_float(q.get("radius", ["500"])[0], 500)
        radius = int(min(MAX_RADIUS, max(100, r)))

        items = fetch(OP, {"tmX": lng, "tmY": lat, "radius": radius}, ttl=20)

        out = {}
        for it in items:
            try:
                ars = (it.get("arsId") or "").strip()
                x = as_float(it.get("gpsX"))
                y = as_float(it.get("gpsY"))
                if not ars or ars == "0" or x is None or y is None or x == 0 or y == 0:
                    continue
                out[ars] = {
                    "arsId": ars,
                    "name": it.get("stationNm") or it.get("stNm"),
                    "lat": y,
                    "lng": x,
                }
            except Exception:
                continue  # 불량 아이템만 버린다
        send(self, {"stops": list(out.values())}, ttl=20)

    def do_OPTIONS(self):
        send(self, {}, ttl=0)
