import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorBoundary } from './ErrorBoundary';
import { useFavoriteRoutes } from './hooks/useFavoriteRoutes';
import { RouteLayer } from './map/RouteLayer';
import { StopsLayer } from './map/StopsLayer';
import { haversine } from './map/busPath';
import { catchPct, catchProb, walkSeconds } from './map/catchBus';
import { routeTypeColor } from './map/routeColor';
import { useMyLocation } from './map/useMyLocation';

const FALLBACK = { lat: 37.5665, lng: 126.978 }; // 서울시청 (위치 권한 거부 시)

// 추적 중이던 버스를 앱을 껐다 켜도 이어서 본다. 마지막 좌표도 같이 저장해 두면
// API 응답이 오기 전에도 지도를 그 자리에 먼저 띄울 수 있다.
const TRACK_KEY = 'busmap.track.v1';
const REF_KEY = 'busmap.refstop.v1'; // 기준 정류장 — "몇 정거장 전" 의 기준
const KEEP_TTL_MS = 6 * 60 * 60 * 1000; // 이보다 오래되면 무의미(그 버스는 이미 차고지)
const SAVE_MIN_MS = 5000; // 좌표 저장 최소 간격

function loadKept(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && Date.now() - v.t < KEEP_TTL_MS ? v : null;
  } catch {
    return null;
  }
}
function keep(key, v) {
  try {
    if (v) localStorage.setItem(key, JSON.stringify({ ...v, t: Date.now() }));
    else localStorage.removeItem(key);
  } catch {
    /* 사파리 사생활 모드 등 — 저장 못 해도 동작에는 지장 없음 */
  }
}
const loadTrack = () => {
  const v = loadKept(TRACK_KEY);
  return v && v.routeId && v.vehicleNo ? v : null;
};

const CONGESTION = { 3: '여유', 4: '보통', 5: '혼잡', 6: '매우 혼잡' };

// 도착정보 갱신 주기. 일일 호출 한도(1,000건)를 아끼려고 20초 → 25초로 늦췄다.
// (서버가 10초 캐시하므로 한 번 더 늘리는 효과가 있고, 남은 시간은 받은 시각 기준으로 빼서 보여준다)
const ARRS_MS = 25000;

const agoText = (dataTm) => {
  if (!/^\d{14}$/.test(dataTm || '')) return null;
  const s = dataTm;
  const epoch = Date.UTC(
    +s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8),
    +s.slice(8, 10) - 9, +s.slice(10, 12), +s.slice(12, 14),
  );
  const sec = Math.round((Date.now() - epoch) / 1000);
  if (sec < 0 || sec > 3600) return null;
  return sec < 60 ? `${sec}초 전` : `${Math.floor(sec / 60)}분 전`;
};

const minText = (sec) => {
  if (sec == null) return null;
  if (sec < 45) return '곧 도착';
  if (sec < 90) return '1분';
  return `${Math.round(sec / 60)}분`;
};

// 소요시간(도보·다음 정류장 등). '곧 도착' 같은 판정 없이 있는 그대로.
const spanText = (sec) => {
  if (sec == null) return null;
  if (sec < 60) return `${sec}초`;
  return `약 ${Math.round(sec / 60)}분`;
};

const probClass = (p) => (p >= 0.7 ? ' is-ok' : p >= 0.4 ? ' is-mid' : ' is-no');

export default function App() {
  const mapEl = useRef(null);
  const rotEl = useRef(null); // 회전 래퍼 (--map-rot CSS 변수 소유)
  const stageEl = useRef(null);
  const mapRotRef = useRef(0);
  const rotSrcRef = useRef('none'); // 'follow' | 'manual' — 회전 값의 출처
  const prevFollowRef = useRef(false);
  const followRef = useRef(false);

  const [map, setMap] = useState(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [searching, setSearching] = useState(false);
  const [installEvt, setInstallEvt] = useState(null);
  const [rotated, setRotated] = useState(false);
  const [toast, setToast] = useState(null);
  const [popup, setPopup] = useState(null); // 버스 마커 탭
  const [stopPop, setStopPop] = useState(null); // 정류장 마커 탭 { arsId, name }
  // 도착정보 공유 상태 — 시트와 지도 배지가 **같은 응답**을 쓴다(차량번호로 이어 붙임).
  // at: 받은 시각(남은 시간을 뺄 기준), list: null 이면 오류
  const [arrs, setArrs] = useState(null); // { arsId, at, list, stopName }
  const [mapErr, setMapErr] = useState(null); // 'key' | 'sdk' | 'timeout' — 카카오 SDK 실패

  const [tracked, setTracked] = useState(loadTrack); // { routeId, routeNo, routeTp, vehicleNo }
  const [trackStat, setTrackStat] = useState(null); // 추적 중 1초마다 오는 최신 정보
  const [centering, setCentering] = useState(true); // 지도를 버스에 붙여 따라갈지
  // "몇 정거장 전" 의 기준이 되는 정류장. 정류장을 탭할 때만 정해진다(현위치로 추측하지 않음).
  const [refStop, setRefStop] = useState(() => loadKept(REF_KEY));
  const [onlyRef, setOnlyRef] = useState(false); // 기준 정류장 경유 노선만 지도에 표시
  const [routeStops, setRouteStops] = useState({}); // routeId -> arsId[] (노선이 서는 정류장)

  const initTrackRef = useRef(tracked); // 마운트 시점의 복원값(지도 초기 중심용)
  const lastSaveRef = useRef(0);
  const { favorites, has, toggle, toggleEnabled } = useFavoriteRoutes();

  const flash = useCallback((msg) => setToast(msg), []);
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const applyRot = useCallback((deg, src) => {
    rotSrcRef.current = src;
    mapRotRef.current = deg;
    rotEl.current?.style.setProperty('--map-rot', `${deg}deg`);
    const m = ((deg % 360) + 360) % 360;
    setRotated(m > 0.5 && m < 359.5);
  }, []);

  // 추적 모드: 바라보는 방향이 항상 지도 12시가 되도록 지도를 -heading 만큼 회전
  const onHeading = useCallback((deg) => applyRot(-deg, 'follow'), [applyRot]);

  const { follow, pos: myPos, walkSpeed, onFab, exitFollow } = useMyLocation(
    map,
    onHeading,
    Boolean(initTrackRef.current), // 복원된 버스를 보여주는 중이면 내 위치로 뺏지 않음
  );

  // 지도 생성 — 복원된 추적이 있으면 그 버스의 마지막 좌표에서 시작(응답 대기 중에도 바로 보임)
  //
  // 카카오 SDK 는 광고 차단·오프라인·키 미설정·도메인 미등록에서 조용히 실패한다.
  // 예전에는 그 경우 window.kakao.maps.load 에서 effect 안에서 터져 흰 화면이 됐다(ErrorBoundary 는
  // 렌더 예외만 잡는다). 이제는 실패를 감지해 안내 카드를 띄운다.
  useEffect(() => {
    let done = false;
    let timer = 0;

    const src = document.querySelector('script[src*="dapi.kakao.com"]')?.getAttribute('src') || '';
    if (src.includes('%VITE_KAKAO_KEY%')) {
      setMapErr('key');
      return undefined;
    }
    const km = window.kakao?.maps;
    if (!km || typeof km.load !== 'function' || window.__kakaoLoadError) {
      setMapErr('sdk');
      return undefined;
    }

    timer = setTimeout(() => {
      if (!done) setMapErr('timeout'); // 스크립트가 왔는데 load 콜백이 안 오는 경우
    }, 8000);

    try {
      km.load(() => {
        done = true;
        clearTimeout(timer);
        const init = initTrackRef.current;
        const c = init && init.lat && init.lng ? init : FALLBACK;
        let m;
        try {
          m = new window.kakao.maps.Map(mapEl.current, {
            center: new window.kakao.maps.LatLng(c.lat, c.lng),
            level: 4,
          });
        } catch (err) {
          console.error('[map] 지도 생성 실패', err);
          setMapErr('sdk');
          return;
        }
        window.kakao.maps.event.addListener(m, 'click', () => {
          setResults(null);
          setPopup(null);
          setStopPop(null);
        });
        setMapErr(null);
        setMap(m);
      });
    } catch (err) {
      done = true;
      clearTimeout(timer);
      console.error('[map] SDK 로드 실패', err);
      setMapErr('sdk');
    }
    return () => clearTimeout(timer);
  }, []);

  // 복원한 추적의 노선이 즐겨찾기에서 빠졌으면(=지도에 안 그려짐) 추적도 정리
  useEffect(() => {
    const t = initTrackRef.current;
    if (t && !favorites.some((f) => f.routeId === t.routeId)) setTracked(null);
    // 마운트 시 한 번만
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    keep(TRACK_KEY, tracked);
    setCentering(true); // 새로 추적을 시작하면 다시 지도를 버스에 붙인다
  }, [tracked]);

  useEffect(() => {
    keep(REF_KEY, refStop);
  }, [refStop]);

  useEffect(() => {
    followRef.current = follow;
  }, [follow]);

  // 도착정보: 시트를 열었거나 '이 정류장 노선만' 필터가 켜져 있는 동안만 25초마다.
  // 한 정류장에 대해 한 번만 받아서 시트(목록)와 지도 배지(차량번호 조인)가 같은 숫자를 쓴다.
  // 탭이 백그라운드면 쉬어 호출 한도를 아낀다.
  const arrsId = stopPop?.arsId || (onlyRef ? refStop?.arsId : null) || null;
  useEffect(() => {
    if (!arrsId) {
      setArrs(null);
      return undefined;
    }
    let alive = true;
    setArrs((p) => (p && p.arsId === arrsId && p.at ? p : { arsId: arrsId, at: 0, list: null, stopName: null }));
    const load = async () => {
      try {
        const r = await fetch(`/api/arrivals?arsId=${encodeURIComponent(arrsId)}`);
        const d = await r.json();
        if (!alive) return;
        setArrs({
          arsId: arrsId,
          at: Date.now(),
          list: Array.isArray(d.arrivals) ? d.arrivals : null,
          stopName: d.stopName || null,
        });
      } catch {
        if (alive) setArrs({ arsId: arrsId, at: Date.now(), list: null, stopName: null });
      }
    };
    load();
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') load();
    }, ARRS_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [arrsId]);

  const onBusClick = useCallback((info) => {
    setResults(null);
    setStopPop(null);
    setPopup(info);
  }, []);

  // 정류장 열기: 기준 정류장으로 잡고 도착정보 시트를 연다.
  // pan=true 면 지도도 그 정류장으로 옮긴다(하단 기준정류장 카드를 탭한 경우).
  const openStop = useCallback(
    (s, pan = false) => {
      setResults(null);
      setPopup(null);
      // 탭한 정류장이 "몇 정거장 전"의 기준이자 도보 안내·점선의 목적지
      setRefStop({ arsId: s.arsId, name: s.name, lat: s.lat, lng: s.lng });
      setStopPop({ arsId: s.arsId, name: s.name });
      if (pan && map && s.lat) {
        setCentering(false); // 버스 따라가기와 충돌하지 않게
        map.panTo(new window.kakao.maps.LatLng(s.lat, s.lng));
      }
    },
    [map],
  );

  const onStopClick = useCallback((s) => openStop(s), [openStop]);

  const onRouteStops = useCallback((routeId, arsIds) => {
    setRouteStops((p) => (p[routeId] ? p : { ...p, [routeId]: arsIds }));
  }, []);

  // 내 위치 → 기준 정류장. 걷는 중이면 실측 보행속도, 멈춰 있으면 평균 보폭 기준.
  const walk = useMemo(() => {
    if (!myPos || !refStop?.lat) return null;
    const meters = Math.round(haversine(myPos, refStop));
    return { meters, sec: walkSeconds(meters, walkSpeed), moving: walkSpeed != null };
  }, [myPos, refStop, walkSpeed]);

  // 시트에 보여줄 도착정보 (이 정류장 것이 아니면 비운다)
  const sheetArrs = arrs && stopPop && arrs.arsId === stopPop.arsId ? arrs : null;
  const arrLoading = !sheetArrs?.at;
  const arrError = Boolean(sheetArrs?.at) && !sheetArrs.list;
  const arrList = sheetArrs?.list || [];
  // 받은 시각 기준으로 흐른 시간만큼 빼서 보여준다 — 25초 캐시 값이 그대로 굳지 않게
  const arrElapsed = sheetArrs?.at ? (Date.now() - sheetArrs.at) / 1000 : 0;
  const secLeft = (leg) =>
    leg && Number.isFinite(leg.sec) ? Math.max(0, Math.round(leg.sec - arrElapsed)) : null;

  // 선택한 정류장까지 연한 회색 점선 (실제 도보 경로가 아니라 방향·거리 감만 주는 용도)
  useEffect(() => {
    if (!map || !myPos || !refStop?.lat) return undefined;
    const { kakao } = window;
    const line = new kakao.maps.Polyline({
      path: [
        new kakao.maps.LatLng(myPos.lat, myPos.lng),
        new kakao.maps.LatLng(refStop.lat, refStop.lng),
      ],
      strokeWeight: 3,
      strokeColor: '#9aa0a8',
      strokeOpacity: 0.9,
      strokeStyle: 'shortdash',
    });
    line.setMap(map);
    return () => line.setMap(null);
  }, [map, myPos, refStop]);

  const startTrack = useCallback(
    (info) => {
      exitFollow(); // 내 위치 추적과 상호 배타
      setTracked({
        routeId: info.routeId,
        routeNo: info.routeNo,
        routeTp: info.routeTp,
        vehicleNo: info.vehicleNo,
      });
      setTrackStat(info);
      setPopup(null);
      setStopPop(null);
      // 예전 "자동 선택" 기능의 잔재(setAutoRouteId)는 상태가 이미 삭제됐는데 호출만 남아 있어
      // 추적을 시작할 때마다 ReferenceError 가 콘솔에 찍혔고 map.setLevel(4) 까지 건너뛰었다.
      if (map && map.getLevel() > 5) map.setLevel(4);
    },
    [exitFollow, map],
  );

  const onTrackStat = useCallback((info) => {
    setTrackStat(info);
    const now = Date.now();
    if (now - lastSaveRef.current < SAVE_MIN_MS) return;
    lastSaveRef.current = now;
    keep(TRACK_KEY, {
      routeId: info.routeId,
      routeNo: info.routeNo,
      routeTp: info.routeTp,
      vehicleNo: info.vehicleNo,
      lat: info.lat,
      lng: info.lng,
    });
  }, []);

  const onTrackLost = useCallback(() => {
    setTracked(null);
    flash('추적하던 버스가 운행을 마쳤어요.');
  }, [flash]);

  const handleFab = () => {
    setCentering(false); // 내 위치를 보겠다는 뜻 — 버스 따라가기는 잠시 멈춤
    onFab();
  };

  const northUp = () => applyRot(0, 'manual');

  // 노선 칩 탭 = 그 노선을 지도에서 껐다 켜기
  const onChip = (r) => {
    const turningOff = r.enabled !== false;
    if (turningOff && tracked?.routeId === r.routeId) setTracked(null); // 안 보이는 버스는 못 따라감
    toggleEnabled(r.routeId);
  };

  const removeRoute = (r) => {
    if (tracked?.routeId === r.routeId) setTracked(null);
    toggle(r);
  };

  // 추적 중인 버스가 지도를 직접 움직이면 '따라가기'만 끈다(추적 자체는 유지)
  useEffect(() => {
    if (!map || !tracked) return undefined;
    const { kakao } = window;
    const release = () => setCentering(false);
    kakao.maps.event.addListener(map, 'dragstart', release);
    return () => kakao.maps.event.removeListener(map, 'dragstart', release);
  }, [map, tracked]);

  // 추적 해제 시(드래그/줌 등) 정북으로 복귀 — 단, 사용자가 직접 돌린 각도는 유지
  useEffect(() => {
    if (prevFollowRef.current && !follow && rotSrcRef.current === 'follow') {
      applyRot(0, 'follow');
    }
    prevFollowRef.current = follow;
  }, [follow, applyRot]);

  // 두 손가락 비틀기 = 회전 / 회전된 상태의 이동 = 화면 기준으로 팬 (카카오 대체)
  //
  // 이전 방식의 문제와 대책
  //  ① 0.16s CSS 트랜지션이 매 move 마다 재시작 → 손가락보다 항상 ~14° 뒤처지고 떼는 순간 튀었다
  //     → 손가락이 닿아 있는 동안은 `is-gesture` 로 트랜지션을 끄고, 뗀 뒤 스냅할 때만 켠다.
  //  ② 모드를 제스처당 한 번만 정했다 → "돌리려는데 확대" · 죽은 구간
  //     → 매 move 에서 각도/배율의 '지배 성분'으로 다시 판단하고, 바뀌면 그 시점을 새 기준으로 삼는다.
  //  ③ 회전 중 2손가락 이동은 카카오가 회전을 모른 채 엉뚱한 방향으로 팬했다
  //     → 회전 중에는 카카오 팬·줌을 끄고(setDraggable/setZoomable) 모든 제스처를 직접 처리한다.
  //  ④ 회전 중심이 화면 중앙 고정이었다 → 두 손가락 중점이 가리키던 지도 좌표를 축으로 돌린다.
  //  ⑤ 손가락 하나를 떼면 그 제스처가 먹통이 됐다 → 남은 손가락으로 팬을 이어 받는다.
  //  ⑥ 정북 스냅이 돌리는 도중에 걸렸다 → 손을 뗄 때만.
  useEffect(() => {
    const stage = stageEl.current;
    if (!stage || !map) return undefined;
    const { kakao } = window;
    const ang = (t) =>
      (Math.atan2(t[1].clientY - t[0].clientY, t[1].clientX - t[0].clientX) * 180) /
      Math.PI;
    const dist = (t) =>
      Math.hypot(t[1].clientX - t[0].clientX, t[1].clientY - t[0].clientY);
    const mid = (t) => ({
      x: (t[0].clientX + t[1].clientX) / 2,
      y: (t[0].clientY + t[1].clientY) / 2,
    });
    const rotAmount = () => {
      const m = ((mapRotRef.current % 360) + 360) % 360;
      return m > 0.5 && m < 359.5 ? m : 0; // 정북이면 0 (카카오 기본 팬 사용)
    };
    let g = null; // 2손가락 제스처
    let pan = null; // 1손가락 팬 (회전된 지도)
    let pivot = null; // 회전 축: { latlng, c: 그 좌표의 현재 컨테이너 좌표 }
    let kakaoOwned = true; // 카카오가 팬·줌을 직접 처리 중인지

    // 회전하는 동안에만 카카오 기본 제스처를 끈다(두 좌표계가 섞이는 것을 막는다).
    // 각도가 0↔0 아님으로 바뀌는 순간에만 호출되므로 내부 상태가 흔들리지 않는다.
    const lockKakao = (off) => {
      if (kakaoOwned === !off) return;
      kakaoOwned = !off;
      map.setDraggable(!off);
      map.setZoomable(!off);
    };

    // 화면 좌표 → 지도 div 컨테이너 좌표 (회전 보정). 핀치 앵커·회전 축 계산용.
    const screenToContainer = (sx, sy) => {
      const r = stage.getBoundingClientRect();
      const ox = sx - (r.left + r.width / 2);
      const oy = sy - (r.top + r.height / 2);
      const rad = (-mapRotRef.current * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const proj = map.getProjection();
      const cd = proj.containerPointFromCoords(map.getCenter());
      return new kakao.maps.Point(cd.x + ox * cos - oy * sin, cd.y + ox * sin + oy * cos);
    };

    // 화면 델타(dx,dy) 만큼 지도를 민다 — 회전각의 역회전으로 컨테이너 좌표로 바꿔서.
    const panScreen = (dx, dy) => {
      const rad = (-rotAmount() * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const mdx = dx * cos - dy * sin;
      const mdy = dx * sin + dy * cos;
      const proj = map.getProjection();
      const c = proj.containerPointFromCoords(map.getCenter());
      map.setCenter(proj.coordsFromContainerPoint(new kakao.maps.Point(c.x - mdx, c.y - mdy)));
    };

    // 두 손가락 중점 아래의 지도 좌표를 회전 축으로 잡는다
    const setPivot = (mx, my) => {
      const proj = map.getProjection();
      const c = screenToContainer(mx, my);
      pivot = { latlng: proj.coordsFromContainerPoint(c), c };
    };

    // 축을 손가락 아래에 붙여 두고 회전 — 축의 컨테이너 좌표가 손가락 중점을 따라가도록
    // 지도 중심을 보정한다(panBy 는 애니메이션이 붙어 제스처 중에 늦게 따라온다).
    const rotateAbout = (deg, mx, my) => {
      applyRot(deg, 'manual');
      if (!pivot) return;
      const want = screenToContainer(mx, my);
      const dx = pivot.c.x - want.x;
      const dy = pivot.c.y - want.y;
      pivot.c = want;
      if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) return;
      const proj = map.getProjection();
      const cc = proj.containerPointFromCoords(map.getCenter());
      map.setCenter(proj.coordsFromContainerPoint(new kakao.maps.Point(cc.x + dx, cc.y + dy)));
    };

    const onStart = (e) => {
      // 손가락이 닿는 동안은 트랜지션 없음 → 매 move 가 새 목표여도 즉시 따라온다
      rotEl.current?.classList.add('is-gesture');

      if (e.touches.length === 1 && followRef.current) {
        // 추적 모드에서 손 대는 즉시 해제 + 전환 없이 정북 복귀
        exitFollow();
        applyRot(0, 'follow');
        const t = e.touches[0];
        pan = rotAmount() !== 0 ? { x: t.clientX, y: t.clientY } : null;
        return;
      }
      if (e.touches.length === 1) {
        pan = rotAmount() !== 0 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
        return;
      }
      if (e.touches.length === 2) {
        pan = null;
        const m = mid(e.touches);
        g = {
          a0: ang(e.touches),
          d0: dist(e.touches),
          r0: mapRotRef.current,
          lvl0: map.getLevel(),
          mode: null,
          mx: m.x,
          my: m.y,
        };
        pivot = null;
        if (rotAmount() !== 0) lockKakao(true); // 회전된 지도는 처음부터 우리가 다 처리
      }
    };

    const onMove = (e) => {
      // 회전된 지도의 한 손가락 팬
      if (pan && e.touches.length === 1) {
        if (rotAmount() === 0) {
          pan = null;
          return;
        }
        setCentering(false); // 직접 이동 → 버스 따라가기 중단
        e.stopPropagation();
        e.preventDefault();
        const t = e.touches[0];
        const dx = t.clientX - pan.x;
        const dy = t.clientY - pan.y;
        pan.x = t.clientX;
        pan.y = t.clientY;
        panScreen(dx, dy);
        return;
      }

      if (!g || e.touches.length !== 2) return;
      let da = ang(e.touches) - g.a0;
      da = ((da + 540) % 360) - 180;
      const scaleF = dist(e.touches) / g.d0;
      const zoomDelta = Math.abs(scaleF - 1);
      const angDelta = Math.abs(da);

      // 지배 성분으로 모드 결정 — 제스처 중에도 다시 본다(한 번 정하면 못 바꾸던 문제)
      if (!g.mode) {
        if (angDelta > 6 && zoomDelta < angDelta / 45) g.mode = 'rotate';
        else if (zoomDelta > 0.08) g.mode = 'zoom';
      } else if (g.mode === 'zoom' && angDelta > 18 && zoomDelta < 0.08) {
        // 확대하다가 돌리기로: 지금 각도·등급을 새 기준으로 (누적 오차 없이)
        g.mode = 'rotate';
        g.a0 = ang(e.touches);
        g.r0 = mapRotRef.current;
        da = 0;
      } else if (g.mode === 'rotate' && zoomDelta > 0.3 && angDelta < 12) {
        g.mode = 'zoom';
        g.d0 = dist(e.touches);
        g.lvl0 = map.getLevel();
      }

      const m = mid(e.touches);

      if (g.mode === 'rotate') {
        e.stopPropagation();
        e.preventDefault();
        lockKakao(true);
        exitFollow();
        if (!pivot) setPivot(m.x, m.y);
        // 스냅은 손을 뗄 때만 — 돌리는 도중에 각도가 순간 이동하지 않게
        rotateAbout(g.r0 + da, m.x, m.y);
        return;
      }

      if (g.mode === 'zoom') {
        if (rotAmount() === 0) return; // 정북이면 카카오 기본 핀치줌 사용
        e.stopPropagation();
        e.preventDefault();
        lockKakao(true);
        const target = Math.max(1, Math.min(13, Math.round(g.lvl0 - Math.log2(scaleF))));
        if (target !== map.getLevel()) {
          const anchor = map
            .getProjection()
            .coordsFromContainerPoint(screenToContainer(m.x, m.y));
          map.setLevel(target, { anchor });
          g.lvl0 = target; // 재기준 (누적 오차 방지)
          g.d0 = dist(e.touches);
        }
        return;
      }

      // 모드 미정 + 회전된 지도: 2손가락 이동도 화면 기준 팬 (카카오는 CSS 회전을 모른다)
      if (rotAmount() !== 0) {
        e.stopPropagation();
        e.preventDefault();
        setCentering(false);
        panScreen(m.x - g.mx, m.y - g.my);
      }
      g.mx = m.x;
      g.my = m.y;
    };

    const onEnd = (e) => {
      if (e.touches.length >= 2) return; // 아직 두 손가락
      g = null;
      pivot = null;
      if (e.touches.length === 1) {
        // 손가락 하나만 떼짐 → 남은 손가락으로 계속 이동(이전엔 여기서 먹통이 됐다)
        const t = e.touches[0];
        pan = rotAmount() !== 0 ? { x: t.clientX, y: t.clientY } : null;
        return;
      }
      pan = null;
      const el = rotEl.current;
      if (el) el.classList.remove('is-gesture'); // 여기서부터 0.16s 트랜지션
      // 정북 근처면 손을 뗄 때 0(또는 90° 배수)으로 스냅 — 트랜지션이 붙어 부드럽게
      const deg = mapRotRef.current;
      const near = Math.round(deg / 90) * 90;
      if (near !== deg && Math.abs(deg - near) <= 6) applyRot(near, 'manual');
      lockKakao(false);
    };

    stage.addEventListener('touchstart', onStart, { capture: true, passive: false });
    stage.addEventListener('touchmove', onMove, { capture: true, passive: false });
    stage.addEventListener('touchend', onEnd, { capture: true });
    stage.addEventListener('touchcancel', onEnd, { capture: true });
    return () => {
      stage.removeEventListener('touchstart', onStart, true);
      stage.removeEventListener('touchmove', onMove, true);
      stage.removeEventListener('touchend', onEnd, true);
      stage.removeEventListener('touchcancel', onEnd, true);
      rotEl.current?.classList.remove('is-gesture');
      lockKakao(false);
    };
  }, [map, applyRot, exitFollow]);

  // PWA 설치 프롬프트 캡처
  useEffect(() => {
    const onPrompt = (e) => {
      e.preventDefault();
      setInstallEvt(e);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, []);

  async function search(e) {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    try {
      const r = await fetch(`/api/route?routeNo=${encodeURIComponent(q)}`);
      const d = await r.json();
      setResults(Array.isArray(d.results) ? d.results : []);
    } catch {
      setResults([]);
    } finally {
      setSearching(false);
    }
  }

  async function install() {
    if (!installEvt) return;
    installEvt.prompt();
    await installEvt.userChoice;
    setInstallEvt(null);
  }

  // 도착정보 한 줄. 내 도보 시간을 알면 "탈 수 있을 확률"을 작게 덧붙인다.
  const arrItem = (a) => {
    const sec = secLeft(a.arr1);
    const p = catchProb(sec, walk?.sec, walk?.meters);
    const pct = catchPct(p);
    return (
      <li key={a.routeId || a.routeNo}>
        <span className="arr__no" style={{ background: routeTypeColor(a.routeType) }}>
          {a.routeNo}
        </span>
        <span className="arr__body">
          {a.dir && <span className="arr__dir">{a.dir} 방면</span>}
          <span className="arr__t1">{a.arr1 ? a.arr1.msg : '정보 없음'}</span>
          {a.arr2 && <span className="arr__t2">다음: {a.arr2.msg}</span>}
          {pct != null && (
            <span className={`arr__p${probClass(p)}`}>탈 확률 {pct}%</span>
          )}
        </span>
        {a.routeId && (
          <button
            className={`arr__add${has(a.routeId) ? ' is-added' : ''}`}
            disabled={has(a.routeId)}
            onClick={() =>
              toggle({ routeId: a.routeId, routeNo: a.routeNo, routeTp: a.routeType })
            }
          >
            {has(a.routeId) ? '추가됨' : '추가'}
          </button>
        )}
      </li>
    );
  };

  // 필터가 켜져 있으면 그 정류장에 서는 노선만 지도에 그린다.
  // 아직 정류장 목록을 못 받은 노선은 일단 남겨둔다(언마운트되면 영영 못 받으므로).
  const filtering = Boolean(onlyRef && refStop?.arsId);
  const shown = favorites.filter(
    (r) =>
      r.enabled !== false && // 칩에서 끈 노선
      (!filtering ||
        r.routeId === tracked?.routeId || // 추적 중인 노선은 필터와 무관하게 유지
        !routeStops[r.routeId] ||
        routeStops[r.routeId].includes(refStop.arsId)),
  );

  // 하단 카드에 보여줄 버스: 추적 중이면 그 버스(실시간), 아니면 방금 탭한 버스.
  // 복원 직후엔 아직 실시간 정보가 없으므로(live=null) '불러오는 중'으로 표시한다.
  const isTracked = Boolean(tracked);
  const live =
    isTracked && trackStat && trackStat.vehicleNo === tracked.vehicleNo ? trackStat : null;
  const card = isTracked ? { ...tracked, ...(live || {}) } : popup;
  const pending = isTracked && !live;

  return (
    <div className="app">
      <div className="map-stage" ref={stageEl}>
        <div className="map-rot" ref={rotEl}>
          <div ref={mapEl} className="map" />
        </div>
      </div>

      {mapErr && (
        <div className="mapfail" role="alert">
          <div className="mapfail__card">
            <b>
              {mapErr === 'key'
                ? '카카오 지도 키가 비어 있어요'
                : mapErr === 'timeout'
                  ? '지도가 응답하지 않아요'
                  : '지도를 불러오지 못했어요'}
            </b>
            <p>
              {mapErr === 'key'
                ? '빌드에 VITE_KAKAO_KEY 가 설정되지 않았어요. 카카오 JavaScript 앱키를 넣고 다시 배포하면 지도가 나타납니다.'
                : '카카오 지도 스크립트를 받지 못했어요. 네트워크·광고 차단을 확인하고 다시 시도해 주세요.'}
            </p>
            <button type="button" onClick={() => window.location.reload()}>
              다시 시도
            </button>
            <span className="mapfail__hint">
              계속되면 카카오 콘솔의 Web 플랫폼 도메인 등록을 확인해 주세요.
            </span>
          </div>
        </div>
      )}

      <div className="topbar">
        <form className="search" onSubmit={search}>
          <span className="search__icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="18" height="18">
              <circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="#7b8394" strokeWidth="2" />
              <path d="M12.8 12.8 L18 18" stroke="#7b8394" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="버스 번호 (예: 273, 마포06)"
            enterKeyHint="search"
          />
          {query && (
            <button
              type="button"
              className="search__clear"
              aria-label="지우기"
              onClick={() => {
                setQuery('');
                setResults(null);
              }}
            >
              ×
            </button>
          )}
          <button type="submit" className="search__go" disabled={searching}>
            {searching ? '…' : '검색'}
          </button>
        </form>

        {filtering && (
          <div className="filterbar">
            <span>
              <b>{refStop.name}</b> 지나는 노선만 표시 중
            </span>
            <button type="button" onClick={() => setOnlyRef(false)}>
              전체 보기
            </button>
          </div>
        )}

        {results && (
          <ul className="results">
            {results.length === 0 && <li className="empty">검색 결과가 없어요</li>}
            {results.map((r) => (
              <li
                key={r.routeId}
                className={has(r.routeId) ? 'is-added' : ''}
                onClick={() => {
                  if (!has(r.routeId)) toggle(r);
                  setResults(null);
                  setQuery('');
                }}
              >
                <span className="no" style={{ background: routeTypeColor(r.routeTp) }}>
                  {r.routeNo}
                </span>
                <span className="ends">
                  {r.start} ↔ {r.end}
                </span>
                <span className="mark">{has(r.routeId) ? '추가됨' : '추가'}</span>
              </li>
            ))}
          </ul>
        )}

        {favorites.length > 0 && (
          <div className="faves">
            {favorites.map((r) => {
              const off = r.enabled === false;
              return (
                <span
                  key={r.routeId}
                  className={`chip${off ? ' chip--off' : ''}`}
                  style={{ '--chip': routeTypeColor(r.routeTp) }}
                >
                  <button
                    className="chip__no"
                    onClick={() => onChip(r)}
                    aria-pressed={!off}
                    title={off ? '지도에 표시' : '지도에서 숨기기'}
                  >
                    {r.routeNo}
                  </button>
                  <button
                    className="chip__x"
                    onClick={() => removeRoute(r)}
                    aria-label={`${r.routeNo} 삭제`}
                  >
                    ×
                  </button>
                </span>
              );
            })}
          </div>
        )}
      </div>

      <div className="bottom">
        {toast && <div className="toast">{toast}</div>}

        <div className="fabs">
          {rotated && !follow && (
            <button className="fab fab--sm" onClick={northUp} aria-label="북쪽으로 정렬">
              N
            </button>
          )}
          {installEvt && (
            <button className="fab fab--sm" onClick={install} aria-label="앱 설치">
              ↓
            </button>
          )}
          <button
            className={`fab${follow ? ' fab--follow' : ''}`}
            onClick={handleFab}
            aria-label="현재 위치"
          >
            ◎
          </button>
        </div>

        {stopPop ? (
          <div className="sheet sheet--scroll">
            <button className="sheet__x" onClick={() => setStopPop(null)} aria-label="닫기">
              ×
            </button>
            <div className="sheet__head">
              <span className="sheet__veh">{stopPop.name || '정류장'}</span>
              {stopPop.arsId && <span className="tag">{stopPop.arsId}</span>}
            </div>

            {walk ? (
              <p className="walk">
                내 위치에서 <b>{walk.meters}m</b> · 걸어서 <b>{spanText(walk.sec)}</b>
                <span className="walk__how">
                  {walk.moving
                    ? `걷는 중 ${walkSpeed.toFixed(1)}m/s 기준`
                    : '평균 보폭 기준 · 실제 동선 감안'}
                </span>
              </p>
            ) : (
              <p className="sheet__note">이 정류장 기준으로 버스가 몇 정거장 전인지 표시해요</p>
            )}

            <button
              type="button"
              className={`sheet__filter${onlyRef ? ' is-on' : ''}`}
              onClick={() => setOnlyRef((v) => !v)}
            >
              {onlyRef ? '전체 노선 다시 보기' : '이 정류장 지나는 노선만 보기'}
            </button>

            {arrLoading && <p className="sheet__msg">도착 정보를 불러오는 중…</p>}
            {arrError && <p className="sheet__msg">도착 정보를 불러올 수 없어요.</p>}
            {!arrLoading && !arrError && arrList.length === 0 && (
              <p className="sheet__msg">도착 예정 버스가 없어요.</p>
            )}
            {!arrLoading &&
              !arrError &&
              arrList.length > 0 &&
              [
                ['내 노선', arrList.filter((a) => a.routeId && has(a.routeId))],
                ['그 외 노선', arrList.filter((a) => !(a.routeId && has(a.routeId)))],
              ].map(([label, list]) =>
                list.length === 0 ? null : (
                  <div key={label}>
                    <h3 className="arr__group">{label}</h3>
                    <ul className="arr">{list.map(arrItem)}</ul>
                  </div>
                ),
              )}
          </div>
        ) : card ? (
          <div className={`sheet${isTracked ? ' sheet--live' : ''}`}>
            <button
              className="sheet__x"
              onClick={() => (isTracked ? setTracked(null) : setPopup(null))}
              aria-label="닫기"
            >
              ×
            </button>
            <div className="sheet__head">
              <span className="badge" style={{ background: routeTypeColor(card.routeTp) }}>
                {card.routeNo}
              </span>
              <span className="sheet__veh">{card.vehicleNo}</span>
              {card.lowFloor && <span className="tag">저상</span>}
              {isTracked && <span className="tag tag--live">추적 중</span>}
            </div>

            {pending ? (
              <p className="lead lead--dim">버스 위치를 불러오는 중…</p>
            ) : card.dest?.notOnRoute ? (
              <p className="lead lead--dim">이 버스는 {card.dest.name} 에 서지 않아요</p>
            ) : card.dest?.passed ? (
              <p className="lead lead--dim">{card.dest.name} 이미 지나갔어요</p>
            ) : card.dest?.stopsAway === 0 ? (
              <p className="lead lead--now">
                <b>{card.dest.name}</b> 도착 — 지금 타세요
              </p>
            ) : card.dest ? (
              <p className="lead">
                <b>{card.dest.stopsAway}</b>정거장 전 · <b>{minText(card.dest.etaSec)}</b>
                <span className="lead__sub">
                  {card.dest.name}까지 {card.dest.meters}m
                  <button type="button" className="lead__clear" onClick={() => setRefStop(null)}>
                    기준 해제
                  </button>
                </span>
              </p>
            ) : (
              <p className="lead lead--dim">
                기다리는 정류장을 지도에서 탭하면 몇 정거장 전인지 알려줘요
              </p>
            )}

            {!pending && (
              <div className="meta">
                <span className={card.stopFlag === 1 ? 'meta--stop' : ''}>
                  {card.stopFlag === 1
                    ? '정류장 정차 중'
                    : card.moving
                      ? `운행 중 ${card.speedKmh}km/h`
                      : '신호 대기'}
                </span>
                {card.nextStopName && (
                  <span>
                    다음 {card.nextStopName}
                    {card.nextStopMeters != null && ` ${card.nextStopMeters}m`}
                    {card.nextStopSec != null && ` · ${spanText(card.nextStopSec)}`}
                  </span>
                )}
                {CONGESTION[card.congestion] && <span>{CONGESTION[card.congestion]}</span>}
                {agoText(card.dataTm) && (
                  <span className="meta__ago">{agoText(card.dataTm)} 정보</span>
                )}
              </div>
            )}

            <div className="acts">
              {isTracked ? (
                <>
                  {!centering && (
                    <button className="btn btn--primary" onClick={() => setCentering(true)}>
                      버스로 이동
                    </button>
                  )}
                  <button className="btn btn--ghost" onClick={() => setTracked(null)}>
                    추적 해제
                  </button>
                </>
              ) : (
                <button className="btn btn--primary" onClick={() => startTrack(card)}>
                  이 버스 추적하기
                </button>
              )}
            </div>
          </div>
        ) : refStop ? (
          <div className="sheet sheet--walk">
            <button className="sheet__x" onClick={() => setRefStop(null)} aria-label="기준 해제">
              ×
            </button>
            {/* 탭하면 그 정류장으로 지도를 옮기고 도착정보를 연다(지도 아이콘 탭과 동일) */}
            <div
              className="sheet__open"
              role="button"
              tabIndex={0}
              onClick={() => openStop(refStop, true)}
              onKeyDown={(e) => e.key === 'Enter' && openStop(refStop, true)}
            >
              <div className="sheet__head">
                <span className="sheet__veh">{refStop.name}</span>
                <span className="tag">기준 정류장</span>
                {filtering && <span className="tag tag--live">경유 노선만</span>}
              </div>
              {walk ? (
                <p className="walk">
                  내 위치에서 <b>{walk.meters}m</b> · 걸어서 <b>{spanText(walk.sec)}</b>
                  <span className="walk__how">
                    {walk.moving
                      ? `걷는 중 ${walkSpeed.toFixed(1)}m/s 기준`
                      : '평균 보폭 기준 · 실제 동선 감안'}
                  </span>
                </p>
              ) : (
                <p className="walk__how">탭하면 이 정류장 도착 정보를 봅니다</p>
              )}
            </div>
          </div>
        ) : favorites.length === 0 ? (
          <div className="sheet sheet--hint">
            <b>버스 번호를 검색해 추가해 보세요.</b>
            <span>
              추가한 노선 칩을 탭하면 나에게 오고 있는 가장 가까운 버스를 바로 따라갑니다.
            </span>
          </div>
        ) : null}
      </div>

      {map && (
        <StopsLayer
          map={map}
          onStopClick={onStopClick}
          pickedArsId={refStop?.arsId || null}
        />
      )}

      {map &&
        shown.map((r) => (
          <ErrorBoundary key={r.routeId} fallback={null}>
            <RouteLayer
              map={map}
              route={r}
              onStops={onRouteStops}
              bus={{
                onBusClick,
                onTrackStat,
                onTrackLost,
                refStop,
                trackCentering: centering,
                trackedVehicleNo:
                  tracked && tracked.routeId === r.routeId ? tracked.vehicleNo : null,
                selectedVehicleNo:
                  popup && popup.routeId === r.routeId ? popup.vehicleNo : null,
                // 필터가 켜진 동안에만 "이 정류장 몇 분 후 도착" 배지를 붙인다
                etaStop: filtering ? refStop : null,
                walkSec: walk?.sec ?? null,
                walkMeters: walk?.meters ?? null,
                // 지도 배지가 시트와 같은 traTime 을 쓰도록 도착정보를 같이 넘긴다
                arrivals: arrs,
                // 노선이 많을수록 폴링 간격을 늘려서(일일 호출 한도) 요청 수를 억제
                routeCount: shown.length,
              }}
            />
          </ErrorBoundary>
        ))}
    </div>
  );
}
