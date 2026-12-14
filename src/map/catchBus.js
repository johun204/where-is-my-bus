// 정류장까지 걸어가는 시간과, 그래서 다음 버스를 탈 수 있을지의 확률.
// (순수 함수 — catchBus.test.mjs 로 검증)
//
// 확률 모델 v2 — "버스와 내가 동시에 도착 = 50%" 라는 예전 가정을 버렸다.
//   margin = 버스도착예정 + 12초 − 내 도보시간
//     12초 = 승하차 정차 11초 − 내 반응 2초 + 도착예정의 '늦는 쪽' 편향 3초
//     → 같은 시각에 도착해도 버스는 아직 서 있고 예정은 늦게 오므로 실제로는 훨씬 잘 탄다.
//   σ(eta) = 7 + 0.12·eta   (예정시간이 길수록 불확실성도 커진다 — 예전 45초 고정의 문제)
//   p = 0.985 / (1 + exp(−margin/σ))   (1.5% 는 만차·줄 서기로 그냥 지나가는 몫)
//
// 우회계수도 거리별로 나눈다. 정류장 20m 앞은 같은 블록·같은 편이라 블록을 돌 이유가 없다.

export const WALK_DEFAULT_V = 1.25; // m/s 성인 평균 보행속도 — 멈춰 있을 때의 가정치
export const WALK_MIN_V = 0.8; // m/s 실측 보행속도 하한 (그보다 느리면 측정 잡음으로 본다)
export const WALK_MAX_V = 2.2; // m/s 상한 (이보다 빠르면 도보가 아님)

const DETOUR_NEAR = 1.0; // 20m 이내: 같은 블록·같은 편 → 직선거리 그대로
const DETOUR_FAR = 1.35; // 50m 이상: 블록을 돌고 횡단보도를 기다린다
const DETOUR_RAMP_M = 30; // 20~50m 사이는 선형 보간

const TRANSIT_S = 12; // s 승하차 11 − 반응 2 + 늦음 편향 3
const SIGMA_BASE = 7; // s 예정시간 오차의 바닥값
const SIGMA_REL = 0.12; // 예정시간에 비례하는 오차
const NO_BOARD = 0.015; // 만차·줄 미탑승 — 어떤 경우에도 못 타는 몫
const STOP_RADIUS_M = 15; // m 이 안에 서 있으면 '정류장 위'로 본다

/** 직선거리(m) → 우회 보정계수. 20m 이내 1.0, 50m 이상 1.35, 그 사이 선형. */
export function walkDetour(meters) {
  if (!Number.isFinite(meters)) return DETOUR_FAR;
  if (meters <= 20) return DETOUR_NEAR;
  if (meters >= 20 + DETOUR_RAMP_M) return DETOUR_FAR;
  return DETOUR_NEAR + ((meters - 20) / DETOUR_RAMP_M) * (DETOUR_FAR - DETOUR_NEAR);
}

/** 직선거리(m) + 실측 보행속도(m/s, 없으면 평균 보폭) → 정류장 도착까지 걸리는 초 */
export function walkSeconds(meters, speed) {
  if (!Number.isFinite(meters) || meters < 0) return null;
  const v =
    Number.isFinite(speed) && speed > WALK_MIN_V / 2
      ? Math.min(WALK_MAX_V, Math.max(WALK_MIN_V, speed))
      : WALK_DEFAULT_V;
  return Math.round((meters * walkDetour(meters)) / v);
}

/** 예정시간(초)에 따른 도착예정 오차의 크기(초) */
export function catchSigma(etaSec) {
  const eta = Number.isFinite(etaSec) ? Math.max(0, etaSec) : 0;
  return SIGMA_BASE + SIGMA_REL * eta;
}

/**
 * 버스가 busSec 뒤 도착, 나는 walkSec 뒤 도착 → 그 버스를 탈 확률(0~1).
 * meters 를 주면 "정류장 코앞(15m 이내)" 바닥값까지 반영한다.
 */
export function catchProb(busSec, walkSec, meters = null) {
  if (!Number.isFinite(busSec) || !Number.isFinite(walkSec)) return null;
  const eta = Math.max(0, busSec);
  const margin = eta + TRANSIT_S - walkSec;
  const p = (1 - NO_BOARD) / (1 + Math.exp(-margin / catchSigma(eta)));
  // 정류장 위에 서 있는데 버스가 아직 오는 중이면 경험적으로 거의 항상 탄다.
  // (이미 지나가 버린 경우는 busSec < 4 로 걸러진다)
  if (Number.isFinite(meters) && meters <= STOP_RADIUS_M && busSec >= 4) {
    return Math.max(p, 1 - NO_BOARD);
  }
  return p;
}

/** 0~1 확률 → 화면에 쓰는 1~99% (추정치라 0%/100% 로 단정하지 않는다) */
export function catchPct(p) {
  if (!Number.isFinite(p)) return null;
  return Math.min(99, Math.max(1, Math.round(p * 100)));
}

/**
 * 지도 마커 옆에 붙이는 "3분 후 · 탈 확률 82%" 한 줄.
 * walkSec 를 모르면(위치 꺼짐 등) 도착 예정만 보여준다.
 */
export function etaBadge(etaSec, walkSec, meters = null) {
  if (!Number.isFinite(etaSec) || etaSec < 0) return null;
  const when = etaSec < 45 ? '곧 도착' : `${Math.max(1, Math.round(etaSec / 60))}분 후`;
  const p = catchProb(etaSec, walkSec, meters);
  if (p == null) return when;
  return `${when} · 탈 확률 ${catchPct(p)}%`;
}
