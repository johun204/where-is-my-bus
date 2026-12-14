import { useEffect, useRef } from 'react';
import { createBusOverlay } from './busOverlay';
import {
  buildPath,
  pointAtDistance,
  projectOnPath,
  projectStopsAlong,
  sidxFor,
} from './busPath';
import { etaBadge } from './catchBus';
import { V_STOP, createTrack, predictAt, snappedAlong, updateTrack } from './predict';
import { routeTypeColor } from './routeColor';

// 폴링 간격 — 공공데이터 일일 한도(1,000건) 안에서 쓰려고 상태별로 나눈다.
//   추적/선택 중(눈으로 쫓는 중)  5초
//   방금 만진 뒤                 12초
//   한동안 손대지 않음           25초
//   탭이 백그라운드              완전 중단
// + 노선이 여러 개면 간격을 늘리고, 요청이 같은 순간에 몰리지 않게 지터를 준다.
const FAST_MS = 3000; // 접속 직후: 최근속도를 빨리 확보
const FAST_COUNT = 2; // 이만큼만 빠르게
const WATCH_MS = 5000; // 추적/선택 중
const NEAR_MS = 12000; // 최근 1분 안에 화면을 만졌다
const FAR_MS = 25000; // 그 뒤
const IDLE_MS = 60000; // s 이 시간 동안 입력이 없으면 FAR
const ROUTE_SCALE = 0.35; // 노선 1개 추가마다 간격 +35% (최대 3배)
const JITTER = 0.15; // ±15% 무작위

const SNAP_M = 120; // 도로형상에서 이만큼 벗어난 좌표는 스냅
const JUMP_M = 3000; // 경로상 이만큼 튀면(순환노선 한 바퀴 등) 상태를 새로 심는다

const VSHOW_TAU = 0.6; // s 표시속도 평활
const CORR_TAU = 0.8; // s 뒤처짐 보정 시간상수 (짧을수록 빨리 따라잡음)
const CORR_MAX = 14; // m/s 뒤처짐 보정 상한(표시속도에 더해지는 최대)
const PULLBACK_MAX = 12; // m/s 예측보다 앞서 있을 때 뒤로 따라 내려가는 최대 속도
const INITIAL_SPEED = 5; // m/s 새 버스의 초기 속도 추정(첫 fix 라 실측 속도 없음)
const RESTORE_MAX_MS = 25000; // 새로고침 복원: 저장상태가 이보다 오래되면 무시

const STAT_MS = 1000; // 추적 중 카드 정보 갱신 주기
const ETA_MIN_V = 3.5; // m/s ETA 계산에 쓰는 하한 속도(정차 중엔 실측이 0 이라 무한대가 됨)
const ETA_DWELL_S = 12; // s ETA 에서 정류장 하나당 더하는 시간
const MISS_LIMIT = 3; // 추적 차량이 연속 이만큼 안 보이면 운행종료로 판단

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * dataTm(KST yyyyMMddHHmmss) → 실측 시각(epoch ms).
 * 형식이 이상하거나, 미래이거나, 한참 오래된 값이면 null — "못 믿는 시각"으로 표시해
 * 호출부가 같은 스냅샷을 새 fix 로 세지 않게 한다(예전 7초 폴백이 만든 거짓 정차 방지).
 */
function fixTimeMs(dataTm) {
  if (!/^\d{14}$/.test(dataTm || '')) return null;
  const s = dataTm;
  const epoch = Date.UTC(
    +s.slice(0, 4),
    +s.slice(4, 6) - 1,
    +s.slice(6, 8),
    +s.slice(8, 10) - 9, // KST → UTC
    +s.slice(10, 12),
    +s.slice(12, 14),
  );
  if (!Number.isFinite(epoch)) return null;
  const lag = Date.now() - epoch;
  if (lag < -5000 || lag > 120000) return null;
  return epoch;
}

// dataTm 이 없거나 못 믿을 때 '같은 스냅샷'인지 판단하는 열쇠
function snapshotKey(b) {
  return `${b.lat}|${b.lng}|${b.sectOrd}|${b.sectDist}|${b.stopFlag}`;
}

function zoomScale(level) {
  return clamp(1.4 ** (4 - level), 0.45, 2.4);
}

// sectOrd + sectDist/fullSectDist(구간 진행률) 로 낸 경로상 위치. GPS 투영보다 안정적.
function sectAlong(b, stopAlongs) {
  const so = b.sectOrd;
  if (!Number.isFinite(so) || so < 1 || so >= stopAlongs.length) return null;
  const start = stopAlongs[so - 1];
  const end = stopAlongs[so];
  if (start == null || end == null || end <= start) return null;
  let f = 0.5;
  if (
    Number.isFinite(b.sectDist) &&
    Number.isFinite(b.fullSectDist) &&
    b.fullSectDist > 0
  ) {
    f = clamp(b.sectDist / b.fullSectDist, 0, 1);
  }
  return start + f * (end - start);
}

/**
 * 노선 하나의 실시간 버스 마커를 그리고 위치를 보정한다.
 *
 * opts:
 *   onBusClick(info)      마커 탭
 *   onTrackStat(info)     추적 중 1초마다 최신 정보
 *   onTrackLost()         추적 차량이 응답에서 사라짐(운행 종료)
 *   trackedVehicleNo      추적 중인 차량번호
 *   selectedVehicleNo     팝업이 열려 있는 차량번호
 *   trackCentering        false 면 추적 중이어도 지도를 따라 옮기지 않음
 *   refStop               { arsId, name } 사용자가 탭한 기준 정류장 (없으면 null)
 *   etaStop               { arsId } 이 정류장 도착예정 배지를 붙일 기준 (없으면 배지 없음)
 *   walkSec               내가 그 정류장까지 걸어가는 데 걸리는 초 — 승차확률 계산용
 *   walkMeters            그 직선거리(m) — 정류장 코앞 판정용
 *   arrivalsByVehicle     Map(차량번호 → 남은 초). 지도 배지가 시트와 같은 traTime 을 쓰게 한다
 *   routeCount            지도에 떠 있는 노선 수 — 많을수록 폴링 간격을 늘린다
 */
export function useBusMarkers(map, route, opts = {}) {
  const busesRef = useRef(new Map());
  const optRef = useRef(opts);
  optRef.current = opts; // 콜백/프롭은 항상 최신 것을 effect 안에서 참조

  useEffect(() => {
    if (!map || !route?.path?.length) return undefined;

    const { kakao } = window;
    const path = buildPath(route.path);
    const color = routeTypeColor(route.routeTp);
    const buses = busesRef.current;
    const stops = route.stops || [];

    // 정류장의 경로상 위치. 순번 제약을 쓰는 단조 투영이라 결과가 곧 오름차순이고,
    // sectAlong(순번 기준)·sidxFor(오름차순 기준) 양쪽에 그대로 쓸 수 있다.
    const nStops = stops.length;
    const stopAlongs = projectStopsAlong(path, stops);

    // 새로고침 복원: 직전 세션이 예측하던 위치·속도를 sessionStorage 에서 되살림.
    const SS_KEY = `busmarkers.${route.routeId}`;
    const restored = new Map();
    try {
      const raw = JSON.parse(sessionStorage.getItem(SS_KEY) || 'null');
      if (raw && Date.now() - raw.t < RESTORE_MAX_MS) {
        const age = (Date.now() - raw.t) / 1000;
        for (const k in raw.b) {
          const [sp, al] = raw.b[k];
          restored.set(k, { speed: sp, along: al + sp * age }); // 저장 후 흐른 시간만큼 전진
        }
      }
    } catch {
      /* 무시 */
    }

    let alive = true;
    let raf = 0;
    let lastFrame = performance.now();
    let scale = zoomScale(map.getLevel());
    let lastTrackCenter = 0;
    let lastStat = 0;
    let missCount = 0;

    // 기준 정류장의 경로상 위치(이 노선에 없으면 null)
    function refStopAlong(refStop) {
      if (!refStop?.arsId) return null;
      const i = stops.findIndex((s) => s.arsId === refStop.arsId);
      return i < 0 ? null : stopAlongs[i];
    }

    /**
     * etaStop 이 주어지면(= 그 정류장 경유 노선만 보기 ON), 그 정류장에 **아직 도착하지 않은**
     * 버스 중 가장 가까운 1대에만 "3분 후 · 탈 확률 82%" 배지를 붙인다.
     * 여러 대에 붙이면 정작 탈 버스가 묻히므로 딱 하나만.
     *
     * ETA 는 도착예정 API 의 traTime 을 우선 쓴다 — 차량번호로 이어 붙일 수 있으므로
     * 시트(도착정보 목록)와 지도 배지가 같은 숫자를 말하게 된다. 없을 때만 거리 추정.
     */
    function arrivalsSecFor(o, vno) {
      const a = o.arrivals;
      if (!a?.list?.length || !a.at) return null;
      const el = Math.max(0, (Date.now() - a.at) / 1000); // 받은 뒤 흐른 시간만큼 차감
      let best = null;
      for (const it of a.list) {
        for (const leg of [it.arr1, it.arr2]) {
          if (!leg || leg.vehicleNo !== vno || !Number.isFinite(leg.sec)) continue;
          const left = Math.max(0, leg.sec - el);
          if (best == null || left < best) best = left;
        }
      }
      return best;
    }

    function applyEtaBadge(o) {
      let badged = null;
      const at = refStopAlong(o.etaStop);
      if (at != null) {
        let best = null;
        for (const [vno, st] of buses) {
          // 정류장을 이미 지난 버스는 제외(-20m 는 도착 직전까지 포함하는 여유)
          if (st.along <= at - 20 && (!best || st.along > best.st.along)) best = { vno, st };
        }
        if (best) {
          const d = destFor(best.st, o.etaStop);
          const arrSec = arrivalsSecFor(o, best.vno);
          const eta = Number.isFinite(arrSec)
            ? arrSec
            : d && !d.passed && !d.notOnRoute
              ? d.etaSec
              : null;
          if (Number.isFinite(eta) && eta >= 0) {
            const text = etaBadge(eta, o.walkSec, d?.meters ?? o.walkMeters ?? null);
            if (text) {
              best.st.overlay.setBadge(text);
              badged = best.vno;
            }
          }
        }
      }
      for (const [vno, st] of buses) if (vno !== badged) st.overlay.setBadge(null);
    }

    // 기준 정류장(사용자가 탭한 정류장)까지 몇 정거장·몇 분 남았는지.
    // 기준이 없으면 null — GPS 최근접으로 추측하지 않는다(방향이 반대인 건너편
    // 정류장을 집어서 엉뚱한 거리가 나오던 원인).
    function destFor(st, refStop) {
      if (!refStop?.arsId) return null;
      // 순환노선은 같은 정류장이 두 번 나올 수 있다 → 버스 앞쪽 첫 번째 것
      let idx = -1;
      for (let i = 0; i < nStops; i++) {
        if (stops[i].arsId !== refStop.arsId) continue;
        if (idx < 0) idx = i;
        if (stopAlongs[i] >= st.along - 30) {
          idx = i;
          break;
        }
      }
      if (idx < 0) return { name: refStop.name, notOnRoute: true };

      const name = stops[idx].name || refStop.name;
      const gap = stopAlongs[idx] - st.along;
      if (gap < -30) return { name, passed: true };
      const here = gap < 30; // 사실상 그 정류장에 와 있음
      const away = Math.max(1, sidxFor(stopAlongs, stopAlongs[idx]) - sidxFor(stopAlongs, st.along) + 1);
      return {
        name,
        stopsAway: here ? 0 : away,
        meters: Math.max(0, Math.round(gap)),
        etaSec: Math.round(
          Math.max(0, gap) / Math.max(st.kf.v, ETA_MIN_V) + (here ? 0 : away - 1) * ETA_DWELL_S,
        ),
      };
    }

    // 카드/팝업에 쓰는 정보 한 덩어리 (마커 탭 시·추적 중 1초마다 같은 형태)
    function infoFor(vno, st) {
      const b = st.gps || {};
      const p = pointAtDistance(path, st.along);
      const dest = destFor(st, optRef.current.refStop);

      // 이 노선 기준 다음 정류장까지 — 내 위치와 무관하다.
      // 정차 중이면 실측 속도가 0 이라 ETA 가 무한대가 되므로 하한 속도를 쓴다.
      const ni = stops.findIndex((s) => s.ord === (b.sectOrd || 0) + 1);
      const nextGap = ni >= 0 ? Math.max(0, stopAlongs[ni] - st.along) : null;

      return {
        routeId: route.routeId,
        routeNo: route.routeNo,
        routeTp: route.routeTp,
        vehicleNo: vno,
        lowFloor: b.lowFloor,
        congestion: b.congestion,
        stopFlag: b.stopFlag,
        dataTm: b.dataTm,
        nextStopName: ni >= 0 ? stops[ni].name : null,
        nextStopMeters: nextGap == null ? null : Math.round(nextGap),
        nextStopSec:
          nextGap == null ? null : Math.round(nextGap / Math.max(st.kf.v, ETA_MIN_V)),
        moving: st.kf.stopFlag !== 1 && st.kf.v >= V_STOP,
        speedKmh: Math.round(st.kf.v * 3.6),
        lat: p.lat,
        lng: p.lng,
        dest,
      };
    }

    const onZoom = () => {
      scale = zoomScale(map.getLevel());
      for (const st of buses.values()) st.overlay.setScale(scale);
    };
    kakao.maps.event.addListener(map, 'zoom_changed', onZoom);

    function frame(now) {
      if (!alive) return;
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      const nowWall = Date.now();
      const kShow = 1 - Math.exp(-dt / VSHOW_TAU);
      const o = optRef.current;
      const trackVno = o.trackedVehicleNo || null;

      for (const [vno, st] of buses) {
        // 정차 중이면 마커를 정류장에 고정(오차 0m), 아니면 실측 이후를 등속 예측.
        const snap = snappedAlong(st.kf);
        const pD = clamp(snap ?? predictAt(st.kf, nowWall).pDes, 0, path.total);

        st.vShown += (st.kf.v - st.vShown) * kShow;
        if (st.vShown < 0) st.vShown = 0;

        const gap = pD - st.along;
        if (gap > 0) {
          const corr = Math.min(gap / CORR_TAU, CORR_MAX);
          st.along = Math.min(st.along + (st.vShown + corr) * dt, pD); // 목표 안 넘김
        } else if (gap < -0.3) {
          // 예측이 뒤로 왔다고 마커를 얼려 두면 안 된다(예전 +129m 고착).
          // 뒤처짐은 치명적이므로 최대 PULLBACK 속도로만, 목표를 지나치지 않게 당긴다.
          st.along = Math.max(st.along - Math.min(PULLBACK_MAX * dt, -gap), pD);
        }
        st.along = clamp(st.along, 0, path.total);

        const p = pointAtDistance(path, st.along);
        const ll = new kakao.maps.LatLng(p.lat, p.lng);
        st.overlay.setPosition(ll);
        st.overlay.setHeading(p.heading);

        const active = vno === trackVno || vno === o.selectedVehicleNo;
        if (active !== st.active) {
          st.active = active;
          st.overlay.setActive(active);
        }
        if (vno === trackVno && o.trackCentering !== false && now - lastTrackCenter > 80) {
          map.setCenter(ll);
          lastTrackCenter = now;
        }
      }

      if (now - lastStat > STAT_MS) {
        lastStat = now;
        if (trackVno) {
          const st = buses.get(trackVno);
          if (st) o.onTrackStat?.(infoFor(trackVno, st));
        }
        applyEtaBadge(o);
      }

      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);

    async function poll() {
      if (!alive || document.visibilityState === 'hidden') return;
      let data;
      try {
        const res = await fetch(`/api/bus-position?routeId=${route.routeId}`);
        data = await res.json();
      } catch {
        return;
      }
      if (!alive) return;
      if (!Array.isArray(data.buses)) return;

      const nowWall = Date.now();
      const seen = new Set();

      for (const b of data.buses) {
        if (!b.vehicleNo) continue;
        seen.add(b.vehicleNo);
        let st = buses.get(b.vehicleNo);
        const key = snapshotKey(b);

        // 같은 실측이 다시 온 경우 — 샘플/상태에 넣지 않는다.
        // (dataTm 이 없거나 못 믿는 값일 때 Δt=0 샘플이 쌓여 속도가 0으로 무너지던 문제)
        if (st && (b.dataTm ? st.dataTm === b.dataTm : st.key === key)) {
          st.gps = b;
          continue;
        }

        const aSect = sectAlong(b, stopAlongs); // sectOrd + 구간진행률 기반 위치
        let hint = st ? st.kf.measAlong : aSect;
        if (hint == null && Number.isFinite(b.sectOrd) && nStops > 1) {
          hint = path.total * clamp(b.sectOrd / nStops, 0, 1);
        }
        const proj = projectOnPath(path, b, hint);
        // 측정 위치 z: GPS 투영 + sectOrd 진행률.
        // 둘이 크게 어긋나면(왕복 공유구간 GPS 오투영) 방향이 확실한 sectOrd 를 채택하고,
        // 앞쪽일 때는 약하게만 섞는다(예전엔 40% 를 무조건 더해 앞으로 밀었다).
        let z = proj.along;
        if (aSect != null) {
          if (Math.abs(aSect - proj.along) > 400) z = aSect;
          else if (aSect > z) z = z * 0.75 + aSect * 0.25;
        }
        const fixAt = fixTimeMs(b.dataTm) ?? nowWall; // 실측 시각(추정)

        if (!st) {
          // 실측 속도가 아직 없으므로: 복원값 있으면 그걸로, 없으면 도시버스 평균 시드.
          const rs = restored.get(b.vehicleNo);
          const seedV = b.stopFlag === 1 ? 0 : rs ? rs.speed : INITIAL_SPEED;
          const seedAlong = clamp(rs ? rs.along : z, 0, path.total);
          const kf = createTrack({ along: seedAlong, fixWall: fixAt, v: seedV, stopFlag: b.stopFlag });
          kf.measAlong = z;
          const p0 = pointAtDistance(path, seedAlong);
          const vno = b.vehicleNo;
          const overlay = createBusOverlay(
            map,
            new kakao.maps.LatLng(p0.lat, p0.lng),
            color,
            route.routeNo,
            scale,
            () => {
              const cur = buses.get(vno);
              if (cur) optRef.current.onBusClick?.(infoFor(vno, cur));
            },
          );
          st = {
            overlay,
            kf,
            along: seedAlong,
            vShown: kf.v,
            gps: b,
            dataTm: b.dataTm,
            key,
            active: false,
          };
          buses.set(vno, st);
          continue;
        }

        if (proj.dist > SNAP_M || Math.abs(z - st.kf.measAlong) > JUMP_M) {
          // 경로 이탈/순환노선 한 바퀴 → 상태를 새로 심는다. 속도 시드는 0(멈춘 걸로 오인 방지).
          st.kf = createTrack({ along: z, fixWall: fixAt, v: b.stopFlag === 1 ? 0 : INITIAL_SPEED, stopFlag: b.stopFlag });
          st.along = clamp(z, 0, path.total);
          st.vShown = st.kf.v;
        } else {
          st.kf = updateTrack(st.kf, {
            along: z,
            fixWall: fixAt,
            stopFlag: b.stopFlag,
            stopAlongs,
          });
        }

        // 새 실측이 마커보다 앞이면 즉시 당긴다(뒤처짐은 치명적).
        // 반대(마커가 앞)는 frame() 이 최대 PULLBACK 속도로 부드럽게 따라 내려간다.
        const ps = clamp(snappedAlong(st.kf) ?? predictAt(st.kf, nowWall).pDes, 0, path.total);
        if (st.along < ps) st.along = ps;

        st.dataTm = b.dataTm;
        st.key = key;
        st.gps = b;
        if (b.vehicleNo === optRef.current.selectedVehicleNo) {
          optRef.current.onBusClick?.(infoFor(b.vehicleNo, st));
        }
      }

      for (const [vno, st] of buses) {
        if (!seen.has(vno)) {
          st.overlay.remove();
          buses.delete(vno);
        }
      }

      // 추적하던 차량이 연속으로 안 보이면 운행 종료/차고지행 → 위로 알림
      const tv = optRef.current.trackedVehicleNo;
      if (tv) {
        if (seen.has(tv)) {
          missCount = 0;
        } else {
          missCount += 1;
          if (missCount >= MISS_LIMIT) {
            missCount = 0;
            optRef.current.onTrackLost?.();
          }
        }
      }

      // 새로고침 대비 스냅샷 (예측 위치·속도)
      try {
        const snap = {};
        for (const [vno, st] of buses) {
          snap[vno] = [Math.round(st.kf.v * 10) / 10, Math.round(st.along)];
        }
        sessionStorage.setItem(SS_KEY, JSON.stringify({ t: Date.now(), b: snap }));
      } catch {
        /* 무시 */
      }
    }

    // ── 폴링 루프: 화면 상태(탭 활성/추적/노선 수)에 따라 간격을 조절하고, 지터를 준다.
    let pollCount = 0;
    let busy = false;
    let timer = 0;
    let lastInput = Date.now();

    const markInput = () => {
      lastInput = Date.now();
    };
    window.addEventListener('pointerdown', markInput, { passive: true });

    function waitMs() {
      const o = optRef.current;
      if (pollCount < FAST_COUNT) return FAST_MS + Math.random() * 600;
      let base;
      if (o.trackedVehicleNo || o.selectedVehicleNo) base = WATCH_MS;
      else if (Date.now() - lastInput < IDLE_MS) base = NEAR_MS;
      else base = FAR_MS;
      const n = Math.max(1, o.routeCount || 1);
      const scaleN = Math.min(3, 1 + ROUTE_SCALE * (n - 1));
      return Math.round(base * scaleN * (1 - JITTER + Math.random() * 2 * JITTER));
    }

    async function tick() {
      if (!alive || busy) return;
      if (document.visibilityState === 'hidden') {
        timer = 0; // 백그라운드: 폴링·쿼터 소모 중단 (visible 되면 다시 시작)
        return;
      }
      busy = true;
      try {
        await poll();
      } finally {
        busy = false;
      }
      if (!alive) return;
      pollCount += 1;
      timer = setTimeout(tick, waitMs());
    }

    const onVisible = () => {
      if (!alive) return;
      if (document.visibilityState === 'hidden') {
        clearTimeout(timer);
        timer = 0;
        return;
      }
      if (!timer) {
        pollCount = 0; // 돌아왔을 땐 최신 위치부터(빠른 폴링 몇 번)
        tick();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    timer = setTimeout(tick, 0);

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      window.removeEventListener('pointerdown', markInput);
      document.removeEventListener('visibilitychange', onVisible);
      kakao.maps.event.removeListener(map, 'zoom_changed', onZoom);
      for (const st of buses.values()) st.overlay.remove();
      buses.clear();
    };
  }, [map, route?.routeId]); // eslint-disable-line react-hooks/exhaustive-deps
}
