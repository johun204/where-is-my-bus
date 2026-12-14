// useBusMarkers 의 poll()/frame() 좌표 계산을 그대로 옮긴 시뮬레이터.
// 목적: ③ 새 모델(칼만 + 정차 스냅 + 출발 재시드)이 "앞서 얼어붙는" 고착을 없앴는지 수치로 확인.
// 실행: node tools/sim_track.mjs
import { buildPath, pointAtDistance, projectOnPath, projectStopsAlong } from '../src/map/busPath.js';
import { createTrack, predictAt, snappedAlong, updateTrack } from '../src/map/predict.js';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const PULLBACK_MAX = 12;
const CORR_TAU = 0.8;
const CORR_MAX = 14;
const INITIAL_SPEED = 5;

// ── 노선: 9km 직선(동서) + 살짝 흔들리는 형상, 400m 마다 정류장 22개
const pts = [];
for (let i = 0; i <= 90; i++) pts.push([126.9 + i * 0.001, 37.5 + Math.sin(i / 5) * 0.00004]);
const path = buildPath(pts);
const stops = [];
for (let i = 0; i < 22; i++) {
  const p = pointAtDistance(path, (path.total / 21) * i);
  stops.push({ lat: p.lat, lng: p.lng, arsId: `s${i}`, ord: i + 1, name: `정류장${i}` });
}
const stopAlongs = projectStopsAlong(path, stops);

// ── 결정적 난수
let seed = 12345;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * Math.sqrt(3); // 분산 1 근사

// ── 실제 버스: 순항 6.5m/s, 정류장 정차 11s, 신호 8곳 20s
const signals = new Map();
for (let i = 0; i < 8; i++) signals.set(Math.round(path.total * ((i + 0.5) / 8)), 20);
const truth = [];
{
  let t = 0;
  let s = 0;
  const dt = 0.5;
  let dwellUntil = 0;
  let stopIdx = 0;
  let nextSignal = [...signals.keys()].sort((a, b) => a - b);
  let sigWait = 0;
  let sigPtr = 0;
  while (t < 1500) {
    let v = 0;
    if (t < dwellUntil) v = 0;
    else if (sigWait > 0) {
      sigWait -= dt;
      v = 0;
    } else {
      v = 6.5;
    }
    s += v * dt;
    // 다음 정류장 도착 → 11초 정차
    if (stopIdx < stopAlongs.length && s >= stopAlongs[stopIdx] && t >= dwellUntil) {
      dwellUntil = t + 11;
      stopIdx += 1;
    }
    // 신호
    if (sigPtr < nextSignal.length && s >= nextSignal[sigPtr] && sigWait <= 0 && t >= dwellUntil) {
      sigWait = signals.get(nextSignal[sigPtr]);
      sigPtr += 1;
    }
    truth.push({ t, s, dwell: t < dwellUntil || sigWait > 0 });
    if (s >= path.total - 50) break;
    t += dt;
  }
}
const truthAt = (t) => {
  const i = Math.min(truth.length - 2, Math.max(0, Math.round(t / 0.5)));
  const a = truth[i];
  const b = truth[Math.min(truth.length - 1, i + 1)];
  const f = Math.min(1, Math.max(0, (t - a.t) / Math.max(0.5, b.t - a.t)));
  return { s: a.s + (b.s - a.s) * f, dwell: a.dwell };
};

// ── API: 5초마다 스냅샷, GPS σ=10m (+3% 이상치)
const T0 = 1_700_000_000_000;
function apiFix(t) {
  const tr = truthAt(t);
  const p = pointAtDistance(path, tr.s);
  const outlier = rnd() < 0.03;
  const sigma = outlier ? 60 : 10;
  const dLat = (gauss() * sigma) / 111_320;
  const dLng = (gauss() * sigma) / (111_320 * Math.cos((p.lat * Math.PI) / 180));
  return {
    lat: p.lat + dLat,
    lng: p.lng + dLng,
    stopFlag: tr.dwell ? 1 : 0,
    fixWall: T0 + t * 1000,
    outlier,
  };
}

// ── 파이프라인 (useBusMarkers 와 동일한 식)
let st = null;
let marker = 0; // 표시 위치
const POLL_MS = 3000;
const FRAME_MS = 100;
const LOG_MS = 5000;
let lastFixKey = null;
let fixAt = 0;
const frameLog = [];

for (let t = 0; t <= 1400; t += FRAME_MS / 1000) {
  const nowWall = T0 + t * 1000;

  // poll
  if (Math.abs((t * 1000) % POLL_MS) < FRAME_MS / 2) {
    const b = apiFix(t);
    const hint = st ? st.measAlong : null;
    const proj = projectOnPath(path, b, hint);
    let z = proj.along;
    const key = `${b.lat}|${b.lng}|${b.stopFlag}`;
    if (!st) {
      const kf = createTrack({ along: z, fixWall: b.fixWall, v: b.stopFlag ? 0 : INITIAL_SPEED, stopFlag: b.stopFlag });
      kf.measAlong = z;
      st = kf;
      marker = z;
    } else if (key !== lastFixKey) {
      if (proj.dist > 120 || Math.abs(z - st.measAlong) > 3000) {
        st = createTrack({ along: z, fixWall: b.fixWall, v: b.stopFlag ? 0 : INITIAL_SPEED, stopFlag: b.stopFlag });
        marker = z;
      } else {
        st = updateTrack(st, { along: z, fixWall: b.fixWall, stopFlag: b.stopFlag, stopAlongs });
      }
      const ps = clamp(snappedAlong(st) ?? predictAt(st, nowWall).pDes, 0, path.total);
      if (marker < ps) marker = ps;
      fixAt = b.fixWall;
    }
    lastFixKey = key;
  }

  // frame
  const snap = snappedAlong(st);
  const pD = clamp(snap ?? predictAt(st, nowWall).pDes, 0, path.total);
  const gap = pD - marker;
  if (gap > 0) {
    const corr = Math.min(gap / CORR_TAU, CORR_MAX);
    marker = Math.min(marker + (st.v + corr) * (FRAME_MS / 1000), pD);
  } else if (gap < -0.3) {
    marker = Math.max(marker - Math.min(PULLBACK_MAX * (FRAME_MS / 1000), -gap), pD);
  }

  if (Math.abs((t * 1000) % LOG_MS) < FRAME_MS / 2) {
    const tr = truthAt(t);
    frameLog.push({ t, err: marker - tr.s, ahead: marker - tr.s > 80, dwell: tr.dwell });
  }
}

// ── 요약
const errs = frameLog.map((r) => Math.abs(r.err)).sort((a, b) => a - b);
const p = (q) => errs[Math.min(errs.length - 1, Math.floor(errs.length * q))];
const bias = frameLog.reduce((s, r) => s + r.err, 0) / frameLog.length;
const rmse = Math.sqrt(frameLog.reduce((s, r) => s + r.err * r.err, 0) / frameLog.length);

// +80m 앞 고착: 오차가 +80m 를 넘는 상태가 3초 이상 지속된 구간
let freeze = 0;
{
  let run = 0;
  for (const r of frameLog) {
    if (r.ahead) {
      run += LOG_MS / 1000;
      if (run === 3) freeze += 1;
    } else run = 0;
  }
}
const dwellErr = frameLog.filter((r) => r.dwell).map((r) => Math.abs(r.err));

console.log(`노선 ${(path.total / 1000).toFixed(2)}km · 정류장 ${stops.length} · 표본 ${frameLog.length}`);
console.log(`bias ${bias.toFixed(1)}m · 중앙|e| ${p(0.5).toFixed(1)}m · p90 ${p(0.9).toFixed(1)}m · RMSE ${rmse.toFixed(1)}m`);
console.log(`+80m 앞 고착(3초 이상) ${freeze}회 · 정차 중 중앙오차 ${(dwellErr.sort((a, b) => a - b)[Math.floor(dwellErr.length / 2)] ?? 0).toFixed(1)}m`);
