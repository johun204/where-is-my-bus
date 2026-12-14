// catchBus.js 자체 검증 — node src/map/catchBus.test.mjs
import assert from 'node:assert';
import {
  WALK_DEFAULT_V,
  catchPct,
  catchProb,
  catchSigma,
  etaBadge,
  walkDetour,
  walkSeconds,
} from './catchBus.js';

// ── 우회계수: 정류장 20m 이내는 블록을 돌지 않는다(1.0), 50m 밖은 1.35
assert.strictEqual(walkDetour(10), 1.0, '10m → 1.0');
assert.strictEqual(walkDetour(20), 1.0, '20m 경계 → 1.0');
assert.ok(Math.abs(walkDetour(35) - 1.175) < 1e-9, `35m → 선형 보간: ${walkDetour(35)}`);
assert.strictEqual(walkDetour(50), 1.35, '50m → 1.35');
assert.strictEqual(walkDetour(500), 1.35, '먼 거리 → 1.35');

// 직선 100m 를 평균 보폭으로 → 우회 보정만큼 직선보다 오래 걸린다
{
  const t = walkSeconds(100, null);
  assert.strictEqual(t, Math.round((100 * 1.35) / WALK_DEFAULT_V));
  assert.ok(t > 100 / WALK_DEFAULT_V, '우회 보정이 반영됨');
}

// 20m 이내는 직선과 같은 시간 → 예전 1.35 배보다 짧다
assert.strictEqual(walkSeconds(20, null), Math.round(20 / WALK_DEFAULT_V), '같은 블록은 직선');

// 빨리 걷는 중이면 더 짧다 (실측 보행속도 반영, 0.8~2.2 로 클램프)
assert.ok(walkSeconds(300, 2.0) < walkSeconds(300, null), '실측 보행속도 반영');
assert.strictEqual(walkSeconds(300, 9), walkSeconds(300, 2.2), '상한 클램프');
assert.strictEqual(walkSeconds(300, 0.5), walkSeconds(300, 0.8), '하한 클램프');
assert.strictEqual(walkSeconds(300, 0.4), walkSeconds(300, null), '정지 판정 이하는 평균 보폭');

// 멈춰 있음(속도 0 또는 null)은 평균 보폭으로 동일 처리
assert.strictEqual(walkSeconds(300, 0), walkSeconds(300, null));
assert.strictEqual(walkSeconds(300, null), walkSeconds(300, undefined));

// 입력이 없으면 null
assert.strictEqual(walkSeconds(null, 1.3), null);
assert.strictEqual(walkSeconds(-5, 1.3), null);

// ── 확률: 예정시간에 비례하는 σ
assert.strictEqual(catchSigma(0), 7, 'σ 바닥값 7초');
assert.strictEqual(catchSigma(100), 19, 'σ = 7 + 0.12·eta');
assert.ok(catchSigma(600) > catchSigma(60), '예정시간이 길수록 불확실성 ↑');

// "동시 도착"도 반반이 아니다 — 승하차 11초 − 반응 2초 + 늦음 편향 3초만큼 유리하다.
// 같은 초에 도착하면 50%가 아니라 63%쯤.
{
  const p = catchProb(120, 120);
  assert.ok(Math.abs(p - 0.985 / (1 + Math.exp(-12 / catchSigma(120)))) < 1e-12, `모델식: ${p}`);
  assert.ok(p > 0.6 && p < 0.66, `동시 도착 → 60%대: ${p}`);
}
// 내 도보시간이 margin 만큼 짧아지는 지점이 정확히 50%
{
  const walkSec = 120 + 12;
  assert.ok(Math.abs(catchProb(120, walkSec) - 0.985 / 2) < 1e-9, '여유 0 + 12초 → 49%');
}

// 여유가 클수록 확률이 오르고, 0~1 을 벗어나지 않으며 단조다
let prev = 0;
for (const margin of [-600, -120, -45, 0, 45, 120, 600]) {
  const p = catchProb(300 + margin, 300);
  assert.ok(p > 0 && p < 1, `확률 범위: ${p}`);
  assert.ok(p > prev, `여유가 클수록 증가: ${margin} → ${p}`);
  prev = p;
}
assert.ok(catchProb(300, 60) > 0.97, '한참 여유 → 거의 확실');
assert.ok(catchProb(60, 300) < 0.01, '이미 늦음 → 거의 불가');
// 1.5% 는 만차·줄 미탑승 몫으로 남긴다
assert.ok(catchProb(3000, 0) < 0.99, '아무리 여유 있어도 100%는 없다');

assert.strictEqual(catchProb(null, 100), null);
assert.strictEqual(catchProb(100, null), null);

// ── 현장 재현: 정류장 옆에 서 있는데 60%대가 나오던 자리
{
  // 20m 앞(같은 블록), 버스 60초 → 예전 70% → 지금 96%
  const walk = walkSeconds(20, null);
  assert.strictEqual(walk, 16, `20m 도보: ${walk}`);
  assert.ok(catchProb(60, walk, 20) > 0.93, `20m·60초: ${catchProb(60, walk, 20)}`);
  // 20m 앞, 버스 30초 → 예전 54% → 지금 91%
  assert.ok(catchProb(30, walk, 20) > 0.88, `20m·30초: ${catchProb(30, walk, 20)}`);
  // 25m, 버스 60초 → 예전 68% → 지금 95%대
  const w25 = walkSeconds(25, null);
  assert.ok(catchProb(60, w25, 25) > 0.93, `25m·60초: ${catchProb(60, w25, 25)}`);
  // 120m 는 여전히 반반 근처 — 멀면 낮게 나오는 게 맞다
  const w120 = walkSeconds(120, null);
  assert.ok(catchProb(120, w120, 120) > 0.45 && catchProb(120, w120, 120) < 0.6, '120m·120초 ~52%');
}

// 정류장 위(15m 이내)에 서 있고 버스가 오는 중이면 바닥값 98.5%
assert.ok(catchProb(60, 300, 10) > 0.98, '정류장 코앞 + 버스 오는 중 → 거의 확실');
// 이미 지나가는 중이면 바닥값을 적용하지 않는다
assert.ok(catchProb(1, 300, 10) < 0.05, '막 떠나는 버스는 바닥값 예외');

// ── 표시용 퍼센트: 0%/100% 로 단정하지 않는다
assert.strictEqual(catchPct(0.9999), 99);
assert.strictEqual(catchPct(0.00001), 1);
assert.strictEqual(catchPct(null), null);

// etaBadge: 도보시간을 모르면 도착 예정만, 알면 확률까지
assert.strictEqual(etaBadge(20, null), '곧 도착');
assert.strictEqual(etaBadge(200, null), '3분 후');
assert.strictEqual(etaBadge(50, null), '1분 후', '45~90초는 1분으로 올림 아닌 최소 1분');
assert.strictEqual(etaBadge(300, 240), '5분 후 · 탈 확률 83%');
assert.strictEqual(etaBadge(3000, 60), '50분 후 · 탈 확률 98%');
assert.ok(etaBadge(60, 3000).endsWith('탈 확률 1%'), etaBadge(60, 3000));
assert.strictEqual(etaBadge(300, 240, 8), '5분 후 · 탈 확률 99%', '정류장 코앞이면 99%');
assert.strictEqual(etaBadge(null, 60), null);
assert.strictEqual(etaBadge(-1, 60), null);

console.log('catchBus.js OK');
