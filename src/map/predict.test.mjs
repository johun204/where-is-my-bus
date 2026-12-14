// predict.js 자체 검증 — 프레임워크 없이: node src/map/predict.test.mjs
import assert from 'node:assert';
import { MAX_EXTRAP_S, RESUME_V, V_STOP, createTrack, predictAt, snappedAlong, updateTrack } from './predict.js';

const T = 1_700_000_000_000; // 기준 wall time
const noStops = [];
const stopped = (t) => createTrack({ along: 1000, fixWall: t, v: 8 });

assert.ok(V_STOP > 0, '표시용 임계값 export');

// ── 등속 예측: 실측 사이를 속도로 메운다
{
  const st = stopped(T);
  assert.strictEqual(predictAt(st, T).pDes, 1000, '실측 시각에는 실측 위치');
  assert.ok(Math.abs(predictAt(st, T + 6000).pDes - 1048) < 1e-9, '6초 뒤 = 8m/s × 6s');
  assert.strictEqual(predictAt(st, T + 6000).vEst, 8);
  // 아무리 오래 응답이 없어도 MAX_EXTRAP_S 를 넘겨 추정하지 않는다
  const far = predictAt(st, T + 600_000).pDes;
  assert.ok(Math.abs(far - (1000 + 8 * MAX_EXTRAP_S)) < 1e-9, `무한 전진 방지: ${far}`);
  // 실측 시각이 미래(기기 시계 오차)여도 뒤로 가지 않는다
  assert.strictEqual(predictAt(st, T - 5000).pDes, 1000, '음수 dt 클램프');
}

// ── 핵심 회귀: 예측이 앞서 있는데 실측이 뒤로 오면(신호·정차) 실제로 뒤로 당겨진다
//    (예전 모델은 along = max(along, a0) 때문에 +100m 앞에 얼어붙었다)
{
  const st = createTrack({ along: 1000, fixWall: T, v: 10, stopFlag: 0 });
  const next = updateTrack(st, { along: 980, fixWall: T + 5000, stopFlag: 0, stopAlongs: noStops });
  assert.ok(next.s < 1050, `전진 예측(1050)보다 뒤로 당겨짐: ${next.s}`);
  assert.ok(next.s > 960, `측정 쪽으로 과하게 튀지 않음: ${next.s}`);
  assert.ok(next.v < 10, `속도도 측정을 따라 줄어듦: ${next.v}`);
}

// ── 같은 스냅샷 반복(Δt=0)으로 속도가 0 으로 무너지지 않는다
{
  const st = createTrack({ along: 1000, fixWall: T, v: 9 });
  const same = updateTrack(st, { along: 1000, fixWall: T, stopFlag: 0, stopAlongs: noStops });
  assert.strictEqual(same.s, 1000);
  assert.ok(same.v > 8, `dt=0 갱신으로 속도가 죽지 않음: ${same.v}`);
  assert.ok(Number.isFinite(same.P00) && next(same), '공분산 유한');
  function next(s) {
    return Number.isFinite(s.P01) && Number.isFinite(s.P11);
  }
}

// ── 정차 스냅: stopFlag=1 이면 가장 가까운 정류장으로 붙이고 속도 0
{
  const st = createTrack({ along: 1000, fixWall: T, v: 5 });
  const at = updateTrack(st, {
    along: 1012,
    fixWall: T + 4000,
    stopFlag: 1,
    stopAlongs: [500, 1000, 1500],
  });
  assert.strictEqual(at.s, 1000, `정류장에 정확히 스냅: ${at.s}`);
  assert.strictEqual(at.v, 0, '정차 속도 0');
  assert.strictEqual(at.dwellStop, 1000);
  assert.strictEqual(snappedAlong(at), 1000, '표시 위치도 정류장');
  // 정차 중에는 예측해도 그 자리 (오차 0m)
  assert.strictEqual(predictAt(at, T + 20_000).pDes, 1000, '정차 중 20초 지나도 제자리');
}

// 정류장이 근처에 없으면(90m 밖) 엉뚱한 정류장에 붙이지 않는다
{
  const st = createTrack({ along: 1000, fixWall: T, v: 5 });
  const at = updateTrack(st, {
    along: 1200,
    fixWall: T + 10_000,
    stopFlag: 1,
    stopAlongs: [1000, 1800],
  });
  assert.ok(Math.abs(at.s - 1200) < 40, `먼 정류장으로 끌려가지 않음: ${at.s}`);
}

// ── 출발 재시드: 서 있다가 stopFlag=0 으로 바뀌면 속도를 RESUME_V 로 (출발 지연 없음)
{
  const at = createTrack({ along: 1000, fixWall: T, v: 0, stopFlag: 1 });
  const go = updateTrack(at, {
    along: 1015,
    fixWall: T + 6000,
    stopFlag: 0,
    stopAlongs: [1000, 1500],
  });
  assert.ok(go.v >= RESUME_V, `출발 속도 재시드: ${go.v}`);
  assert.strictEqual(go.dwellStop, null, '정차 상태 해제');
  assert.ok(predictAt(go, T + 7000).pDes > 1015, '출발 후 전진');
}

// ── 이상치(순간이동·오투영): 상태를 끌지 않는다
{
  const st = createTrack({ along: 1000, fixWall: T, v: 8 });
  const jump = updateTrack(st, {
    along: 3000,
    fixWall: T + 2000,
    stopFlag: 0,
    stopAlongs: noStops,
  });
  assert.ok(jump.s < 1100, `3000m 점프를 따라가지 않음: ${jump.s}`);
  assert.ok(jump.v < 12, `속도도 폭주하지 않음: ${jump.v}`);
  // 반대로 아주 큰 y 라도 25m/s 이내면 게이팅만 약하게 걸리고 조금은 반영된다
  const soft = updateTrack(st, { along: 1200, fixWall: T + 10_000, stopFlag: 0, stopAlongs: noStops });
  assert.ok(soft.s > 1000 && soft.s < 1300, `약한 반영: ${soft.s}`);
}

// ── 모드(q): 정지/주행은 실효속도가 아니라 '최근 두 실측의 변위'로 판단
{
  const st = createTrack({ along: 1000, fixWall: T, v: 6 });
  const still = updateTrack(st, { along: 1001, fixWall: T + 5000, stopFlag: 0, stopAlongs: noStops });
  assert.strictEqual(still.q, 0.4, `변위 1m/5s → 정차 모드: ${still.q}`);
  const run = updateTrack(st, { along: 1035, fixWall: T + 5000, stopFlag: 0, stopAlongs: noStops });
  assert.strictEqual(run.q, 1.2, `변위 35m/5s → 주행 모드: ${run.q}`);
}

// ── 실측 노이즈가 있어도 등속 구간을 따라잡는다 (재현성 있는 의사 난수)
{
  let seed = 1;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 - 0.5; // -0.5 ~ 0.5
  };
  const trueV = 7;
  let st = createTrack({ along: 0, fixWall: T, v: 0 });
  let errSum = 0;
  let errN = 0;
  let vSum = 0;
  let vN = 0;
  for (let i = 1; i <= 60; i++) {
    const fixAt = T + i * 5000;
    const truth = trueV * i * 5;
    const z = truth + rnd() * 20; // ±10m GPS 잡음
    st = updateTrack(st, { along: z, fixWall: fixAt, stopFlag: 0, stopAlongs: noStops });
    if (i > 5) {
      errSum += Math.abs(st.s - truth);
      errN += 1;
    }
    if (i > 50) {
      vSum += st.v;
      vN += 1;
    }
  }
  const mae = errSum / errN;
  const vAvg = vSum / vN;
  assert.ok(mae < 12, `등속 구간 평균오차 ${mae.toFixed(1)}m < 12m`);
  // 순간 속도는 잡음에 흔들리므로 평균으로 본다(위치가 12m 안에 있으면 충분)
  assert.ok(Math.abs(vAvg - trueV) < 1.5, `속도 수렴 ${vAvg.toFixed(2)} ≈ ${trueV}`);
}

// ── 실측 지연이 길 때(실무 dataTm 은 10~30초 전) 속도 스파이크가 그대로 곱해지지 않는다
{
  let st = createTrack({ along: 0, fixWall: T, v: 2 });
  for (let i = 1; i <= 4; i++) {
    st = updateTrack(st, { along: i * 20, fixWall: T + i * 10_000, stopFlag: 0, stopAlongs: noStops });
  }
  const spiked = { ...st, v: 11 }; // GPS 잡음으로 순간속도만 11m/s 로 튄 상태
  const p = predictAt(spiked, spiked.fixWall + 20_000).pDes;
  assert.ok(p < spiked.s + 11 * 20, `스파이크 억제: ${p.toFixed(0)} < ${(spiked.s + 220).toFixed(0)}`);
  assert.ok(p > spiked.s + 1.5 * 20, `그래도 최근 평균 근처는 간다: ${p.toFixed(0)}`);
  // 빠른 버스(광역)는 상한이 걸리지 않는다
  let fast = createTrack({ along: 0, fixWall: T, v: 20 });
  for (let i = 1; i <= 4; i++) {
    fast = updateTrack(fast, { along: i * 200, fixWall: T + i * 10_000, stopFlag: 0, stopAlongs: noStops });
  }
  assert.ok(
    Math.abs(predictAt(fast, fast.fixWall + 20_000).pDes - (fast.s + 20 * 20)) < 5,
    '고속에서는 상한이 걸리지 않음',
  );
}

// ── 불변식: 어떤 조합에서도 NaN 이나 음수 분산이 나오지 않는다
for (const flag of [0, 1]) {
  for (const v of [0, 0.5, 3, 12, 40]) {
    for (const dt of [0, 1, 7, 25, 120]) {
      const st = createTrack({ along: 1000, fixWall: T, v, stopFlag: flag });
      const n = updateTrack(st, {
        along: 1000 + v * dt,
        fixWall: T + dt * 1000,
        stopFlag: flag,
        stopAlongs: [1050, 1400],
      });
      for (const k of ['s', 'v', 'P00', 'P01', 'P11']) {
        assert.ok(Number.isFinite(n[k]), `NaN flag=${flag} v=${v} dt=${dt} ${k}`);
      }
      assert.ok(n.P00 > 0 && n.P11 > 0, `분산 양수 flag=${flag} v=${v} dt=${dt}`);
      assert.ok(n.v >= -2 && n.v <= 20, `속도 범위 flag=${flag} v=${v} dt=${dt} → ${n.v}`);
    }
  }
}

console.log('predict.js OK');
