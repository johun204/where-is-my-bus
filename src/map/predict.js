// 준실시간 버스 위치 추정 (순수 함수 — predict.test.mjs 로 검증).
//
// 모델: 1D 칼만(등속 + 가속잡음) + 정차 스냅 + 출발 재시드  (보고서 V5)
//
// 왜 예전 모델을 버렸나
//  - 예전에는 "마커는 마지막 실측보다 뒤로 가지 않는다"는 불변식을 poll() 의
//    `along = max(along, a0)` 와 frame() 의 `if (along < refAlong) along = refAlong` 으로
//    지켰다. 그런데 버스가 신호에 걸려 실측이 예측보다 뒤로 오면 고칠 방법이 없어
//    마커가 앞선 자리에 그대로 얼어붙었다(시뮬 +129m 지점에서 55초, 최대 +164m).
//    사용자는 한 블록 앞 버스를 자기 버스로 착각한다.
//  - 칼만은 상태(위치·속도)가 측정 쪽으로 당겨지므로 고착이 구조적으로 생기지 않는다.
//    폴링 사이는 등속 예측이 메우고, 가속잡음 q 가 정차/주행 모드를 반영한다.
//  - 정차(stopFlag=1)는 가장 가까운 정류장으로 스냅해 오차를 0m 로 만들고,
//    다음 실측에서 stopFlag=0 으로 바뀌면 속도를 RESUME_V 로 재시드해 출발을 늦게 알지 않는다.
//    (정차 중 속도를 0으로 강하게 붙잡는 모델은 출발 순간 40m 뒤처지는 반례가 있었다.)
//
// 상태 x = [s(경로상 위치 m), v(m/s)], 측정 z = s.
// 예측은 F = [[1,dt],[0,1]], Q = q²·[[dt³/3, dt²/2],[dt²/2, dt]].
import { nearestStopAlong } from './busPath.js'; // node 로 테스트 실행 가능하게 확장자 명시

export const V_STOP = 0.8; // m/s 표시용 — 이 미만이면 '멈춤'으로 보여준다
export const MAX_EXTRAP_S = 30; // s 실측 이후 이 시간까지만 예측 전진 (그 이상은 못 믿음)
export const RESUME_V = 4.5; // m/s 정차 후 출발 시 속도 재시드

const SIGMA_GPS = 10; // m 측정 잡음 (R = σ²)
const Q_RUN = 1.2; // m/s² 주행 중 가속잡음
const Q_STOP = 0.4; // m/s² 정차·신호 중
const SNAP_M = 90; // m 정차 스냅 최대거리
const GATE_K = 4; // 4σ 를 넘는 측정은 이상치
const GATE_R_SCALE = 10; // 이상치일 때 측정 잡음을 키워 약하게만 반영
const MAX_IMPLIED_V = 25; // m/s 실측 간 이동이 이보다 빠르면 오투영/순간이동 → 버림
const STILL_M = 3; // m 최근 두 실측 변위가 이보다 작으면 정차로 판단
const STILL_MIN_DT = 2; // s 그 판단에 필요한 최소 실측 간격
const V_MIN = -2; // m/s 역주행 허용 하한(경로상 뒤로 가는 경우)
const V_MAX = 20;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * 새 추적 상태. 첫 실측에는 속도를 모르므로 v 는 호출부가 시드한다.
 *   along    실측 위치(m)
 *   fixWall  실측 시각(ms)
 *   v        초기 속도(m/s)
 *   stopFlag 1이면 정류장 정차
 */
export function createTrack({ along = 0, fixWall = 0, v = 0, stopFlag = 0 } = {}) {
  const stopped = Number(stopFlag) === 1;
  return {
    s: along,
    v: stopped ? 0 : clamp(v, V_MIN, V_MAX),
    P00: SIGMA_GPS * SIGMA_GPS,
    P01: 0,
    P11: stopped ? 4 : 9,
    fixWall,
    measAlong: along,
    q: stopped ? Q_STOP : Q_RUN,
    stopFlag: stopped ? 1 : 0,
    dwellStop: stopped ? along : null, // 서 있는 정류장의 경로상 위치
    dwellSince: stopped ? fixWall : null,
    recent: [{ a: along, t: fixWall }], // 장기 예측용 최근 실측(잡음에 강한 평균속도 산출)
    vSlow: stopped ? 0 : clamp(v, V_MIN, V_MAX),
  };
}

// 최근 실측으로 낸 '잡음에 강한' 평균속도. 긴 공백 예측에만 쓴다.
function slowSpeed(recent, fallback) {
  if (!recent || recent.length < 2) return fallback;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const span = (last.t - first.t) / 1000;
  if (span < 8) return fallback; // 짧은 구간은 잡음이 크다
  return clamp((last.a - first.a) / span, V_MIN, V_MAX);
}

/**
 * 지금 이 순간의 위치·속도 (상태를 바꾸지 않는다).
 * 실측 이후 MAX_EXTRAP_S 까지만 전진 — API 가 죽어도 마커가 무한정 앞서지 않게.
 *
 * 실무에서 dataTm 은 흔히 10~30초 전 값이다(실측 확인: 10~32초, 간혹 90초+).
 * 그만큼 긴 구간을 순간속도로 곱하면 속도 잡음(±2m/s)이 수십 m 앞섬으로 커지므로,
 * 6초를 넘는 예측은 '최근 실측 평균속도 + 3.5m/s' 를 상한으로 둔다(급가속은 허용, 스파이크만 억제).
 */
export function predictAt(st, nowWall) {
  const dt = clamp((nowWall - st.fixWall) / 1000, 0, MAX_EXTRAP_S);
  let v = st.v;
  if (dt > 6 && Number.isFinite(st.vSlow)) v = Math.min(v, Math.max(st.vSlow, 0) + 3.5);
  return { pDes: st.s + v * dt, vEst: st.v, dt };
}

/**
 * 새 실측을 반영한 다음 상태를 돌려준다 (입력 상태는 건드리지 않는다).
 *   obs: { along 실측 위치, fixWall 실측 시각, stopFlag, stopAlongs }
 *
 * fixWall 은 호출부가 dataTm 으로 역산한 '실측 시각'이다. 시각을 못 믿어
 * now 로 대신 넣은 경우에도, 같은 스냅샷이 반복되면 호출부가 이 함수를 부르지 않는다
 * (Δt=0 인 샘플이 쌓여 속도가 0으로 무너지는 거짓 정차 방지 — useBusMarkers 참고).
 */
export function updateTrack(prev, obs) {
  const stopAlongs = obs.stopAlongs || [];
  const stopFlag = Number(obs.stopFlag) === 1 ? 1 : 0;
  const z = obs.along;
  if (!Number.isFinite(z)) return { ...prev };

  // ── 1) 실측 시각까지 예측 (모드별 가속잡음)
  const rawDt = Math.max(0, (obs.fixWall - prev.fixWall) / 1000);
  const dt = Math.min(rawDt, MAX_EXTRAP_S);
  let { s, v, P00, P01, P11 } = prev;
  const q = prev.q;
  if (dt > 0) {
    s += v * dt;
    P00 += dt * (2 * P01 + dt * P11) + (q * q * dt * dt * dt) / 3;
    P01 += dt * P11 + (q * q * dt * dt) / 2;
    P11 += q * q * dt;
  }

  // ── 2) 게이팅 + 갱신
  const implied = rawDt > 0.5 ? (z - prev.measAlong) / rawDt : 0;
  const teleport = Math.abs(implied) > MAX_IMPLIED_V; // 오투영·한 바퀴 되감김 등 
  const y = z - s;
  let R = SIGMA_GPS * SIGMA_GPS;
  if (Math.abs(y) > GATE_K * Math.sqrt(P00 + R)) R *= GATE_R_SCALE; // 이상치는 약하게만
  if (!teleport) {
    const S = P00 + R;
    const K0 = P00 / S;
    const K1 = P01 / S;
    s += K0 * y;
    v += K1 * y;
    P00 -= K0 * P00;
    P01 -= K0 * P01;
    P11 -= K1 * P01;
  }
  v = clamp(v, V_MIN, V_MAX);
  P00 = Math.max(P00, 1); // 수치적으로 0 이 되면 영원히 측정을 안 믿게 된다
  P11 = Math.max(P11, 1);

  // ── 3) 정차 스냅: "정류장에 서 있다"는 API 의 사실을 GPS 노이즈보다 믿는다.
  //      사용자가 정확도를 가장 원하는 순간이라 오차를 0m 로 만든다.
  let dwellStop = prev.dwellStop;
  let dwellSince = prev.dwellSince;
  if (stopFlag === 1) {
    // 스냅 기준은 '측정 위치'다 — 예측 위치로 붙이면 50m 앞 정류장으로 거꾸로 끌려간다.
    const at = nearestStopAlong(stopAlongs, z, SNAP_M);
    if (at != null) {
      s = at;
      P00 = 25;
    }
    v = 0; // 정류장을 못 찾아도 '멈춤'은 API 의 사실이므로 속도는 0
    P11 = 4;
    if (prev.dwellStop == null) dwellSince = obs.fixWall; // '우리가 처음 본' 시각
    dwellStop = s;
  } else if (prev.dwellStop != null) {
    // ── 4) 출발 재시드: 서 있다가(또는 서 있던 것을 처음 봤다가) stopFlag=0
    v = Math.max(v, RESUME_V);
    P11 = Math.max(P11, 9);
    dwellStop = null;
    dwellSince = null;
  }

  // ── 5) 모드(q) 갱신: 실효속도 추정치가 아니라 '최근 두 실측의 변위'로 판단한다
  //      (정차시간이 섞인 평균속도는 출발을 몇 초씩 늦게 알려 준다).
  const moved = Math.abs(z - prev.measAlong);
  const still = stopFlag === 1 || (rawDt >= STILL_MIN_DT && moved < STILL_M);
  const recent = [...(prev.recent || []), { a: z, t: obs.fixWall }].slice(-6);

  return {
    s,
    v,
    P00,
    P01,
    P11,
    fixWall: obs.fixWall,
    measAlong: z,
    q: still ? Q_STOP : Q_RUN,
    stopFlag,
    dwellStop,
    dwellSince,
    recent,
    vSlow: stopFlag === 1 && v === 0 ? 0 : slowSpeed(recent, v),
  };
}

/** 정차 중 마커를 정류장에 고정하기 위한 표시 위치 (정차가 아니면 null) */
export function snappedAlong(st) {
  return st.stopFlag === 1 && st.dwellStop != null ? st.dwellStop : null;
}
