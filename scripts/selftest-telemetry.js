// 遥测记录自测：会话识别（行车/充电/停车）+ 里程/能耗积分 + 本地存储裁剪
// 运行：node scripts/selftest-telemetry.js
'use strict';

const path = require('path');
const ROOT = path.join(__dirname, '..');

const { TelemetryRecorder } = require(path.join(ROOT, 'core/telemetryRecorder'));
const { TelemetryStore } = require(path.join(ROOT, 'core/telemetryStore'));

let passed = 0;
let failed = 0;
function ok(cond, name) {
  if (cond) { passed++; }
  else { failed++; console.log('  FAIL: ' + name); }
}
function near(actual, expected, slack, name) {
  ok(Math.abs(actual - expected) <= slack,
    name + ' (got ' + actual + ' want≈' + expected + ' ±' + slack + ')');
}

// ── 测试替身 ──────────────────────────────────────────────────────
const MEM = {};
const memStorage = {
  get(k) { return MEM[k]; },
  set(k, v) { MEM[k] = v; },
  remove(k) { delete MEM[k]; },
};
function newStore() {
  // 每个场景使用干净的存储，避免共享 MEM 造成用例互相污染
  for (const k of Object.keys(MEM)) delete MEM[k];
  return new TelemetryStore({ storage: memStorage });
}

function makeVs(over, linkReady) {
  const snap = {
    speedKmh: 0, motorPowerKw: 0, batteryLevel: 80, batteryRangeKm: 400,
    gear: 'P', doors: [false, false, false, false, false, false], locked: true,
    charging: false, chargePowerKw: 0, insideTemp: 20, outsideTemp: 20,
    tpms: [2.9, 2.9, 2.9, 2.9], latitude: 31.2, longitude: 121.5, locationName: 'Pudong',
  };
  Object.assign(snap, over || {});
  return {
    snap: snap,
    fresh: { drive: true, battery: true, gear: true, doors: true, charge: true, climate: true, tpms: true, location: true },
    link: { state: linkReady === false ? 'idle' : 'ready', detail: '', ready: linkReady !== false },
  };
}

function runner(store) {
  const state = { now: 0, vs: makeVs() };
  const rec = new TelemetryRecorder({
    vin: 'TESTVIN0000000001',
    store: store,
    now: function () { return state.now; },
  });
  rec.setProvider(function () { return state.vs; });
  return {
    rec: rec,
    state: state,
    tickAt(t, over, linkReady) {
      state.now = t;
      if (over || linkReady !== undefined) state.vs = makeVs(over, linkReady);
      rec.tick(t);
    },
  };
}

// ── 1. 行车：起步/路口停车迟滞/里程与能耗积分 ────────────────────
(function testTrip() {
  const store = newStore();
  const r = runner(store);
  // 0~10s：D 档 30km/h 匀速，功率 15kW；SOC 从 80 缓慢下降
  r.tickAt(0, { gear: 'D', speedKmh: 30, motorPowerKw: 15, batteryLevel: 80 });
  r.tickAt(1000, { gear: 'D', speedKmh: 30, motorPowerKw: 15, batteryLevel: 80 });
  for (let t = 2000; t <= 10000; t += 1000) {
    r.tickAt(t, { gear: 'D', speedKmh: 30, motorPowerKw: 15, batteryLevel: 80 - (t / 10000) * 1 });
  }
  ok(r.rec.mode === 'trip', '行车会话已开始');
  // 停车 15s 后才结束（迟滞），期间不积分
  r.tickAt(11000, { gear: 'P', speedKmh: 0, motorPowerKw: 0, batteryLevel: 79 });
  ok(r.rec.mode === 'trip', '停车不足退出阈值仍保持行车会话');
  r.tickAt(26000, { gear: 'P', speedKmh: 0, motorPowerKw: 0, batteryLevel: 79 });
  ok(r.rec.mode === 'park', '15s 停车后切到停车会话');

  const trips = store.list('TESTVIN0000000001', 'trip');
  ok(trips.length === 1, '行程已落库');
  const t = trips[0];
  // 2000~10000 共 8 个积分片，每片 1s：30/3600*8 = 0.0667km
  near(t.distanceKm, 0.07, 0.01, '行驶里程积分');
  near(t.energyKwh, 15 / 3600 * 8, 0.005, '驱动能耗积分');
  ok(t.maxSpeedKmh === 30, '最高车速');
  ok(t.startSoc === 80 && t.endSoc === 79, '起止 SOC');
  ok(t.durationMs === 24000, '行程时长（起步到停车迟滞结束）');
  ok(t.endedBy === 'auto', '结束原因 auto');
  ok(t.track.length >= 1, '轨迹点已记录');

  // 停车会话：26000 起，90000 停止 = 64s ≥ 60s 阈值
  r.tickAt(90000, { gear: 'P', speedKmh: 0, batteryLevel: 78 });
  r.rec.stop('test');
  const parks = store.list('TESTVIN0000000001', 'park');
  ok(parks.length === 1, '停车会话已落库');
  ok(parks[0].durationMs === 64000, '停车时长');
  ok(parks[0].socDrop === 1, '停车掉电');

  const stats = store.stats('TESTVIN0000000001');
  ok(stats.trip.count === 1 && stats.park.count === 1, '统计计数');
})();

// ── 2. 充电：功率积分 / SOC 增量 / 结束迟滞 ────────────────────────
(function testCharge() {
  const store = newStore();
  const r = runner(store);
  r.tickAt(0, { charging: true, chargePowerKw: 11, batteryLevel: 50, speedKmh: 0, gear: 'P' });
  for (let t = 1000; t <= 3000; t += 1000) {
    r.tickAt(t, { charging: true, chargePowerKw: 11, batteryLevel: 50 });
  }
  ok(r.rec.mode === 'charge', '充电会话已开始');
  for (let t = 4000; t <= 63000; t += 1000) {
    r.tickAt(t, { charging: true, chargePowerKw: 11, batteryLevel: 50 + (t / 63000) * 20 });
  }
  // 停止充电 → 60s 迟滞
  r.tickAt(64000, { charging: false, chargePowerKw: 0, batteryLevel: 70, speedKmh: 0, gear: 'P' });
  ok(r.rec.mode === 'charge', '停止不足 60s 仍保持充电会话');
  r.tickAt(124000, { charging: false, chargePowerKw: 0, batteryLevel: 70, speedKmh: 0, gear: 'P' });
  ok(r.rec.mode === 'park', '60s 后结束充电并切停车');

  const charges = store.list('TESTVIN0000000001', 'charge');
  ok(charges.length === 1, '充电会话已落库');
  const c = charges[0];
  ok(c.energyKwh > 0.15, '充电电量积分 (got ' + c.energyKwh + ')');
  ok(c.maxPowerKw === 11, '最高充电功率');
  ok(c.socAdded === 20, 'SOC 增量');
  ok(c.estimated !== true, '有功率积分时不使用估算兜底');
})();

// ── 3. 短停车丢弃 + 断链结束 ──────────────────────────────────────
(function testParkAndDisconnect() {
  const store = newStore();
  const r = runner(store);
  // 8s 进入停车，但 30s 就停止 → 不足 60s，丢弃
  for (let t = 0; t <= 8000; t += 1000) r.tickAt(t, { gear: 'P', speedKmh: 0 });
  ok(r.rec.mode === 'park', '停车会话已开始');
  r.rec.stop('test');
  ok(store.list('TESTVIN0000000001', 'park').length === 0, '过短停车被丢弃');

  // 行车中断链：离线 30s 才结束，标记 disconnect
  const r2 = runner(store);
  for (let t = 0; t <= 2000; t += 1000) r2.tickAt(t, { gear: 'D', speedKmh: 40 });
  ok(r2.rec.mode === 'trip', '第二段行车已开始');
  for (let t = 3000; t <= 34000; t += 1000) r2.tickAt(t, { gear: 'D', speedKmh: 40 }, false);
  const trips = store.list('TESTVIN0000000001', 'trip');
  ok(trips.length === 1, '断链后行程落库');
  ok(trips[0].endedBy === 'disconnect', '断链结束原因');
})();

// ── 4. 存储：滚动裁剪 + 汇总 ──────────────────────────────────────
(function testStore() {
  const store = new TelemetryStore({ storage: memStorage, caps: { trip: 3, charge: 1, park: 1 } });
  const vin = 'CAPTEST';
  for (let i = 0; i < 5; i++) {
    store.append(vin, 'trip', { id: 't' + i, startAt: i, durationMs: 1000, distanceKm: 1, energyKwh: 0.1 });
  }
  const trips = store.list(vin, 'trip');
  ok(trips.length === 3, '按条数裁剪');
  ok(trips[0].id === 't4' && trips[2].id === 't2', '保留最新记录且倒序');
  ok(store.remove(vin, 'trip', 't4') === true, '删除记录');
  ok(store.list(vin, 'trip').length === 2, '删除后数量');
  store.clear(vin);
  ok(store.list(vin, 'trip').length === 0, '清空记录');
})();

console.log('\n遥测记录自测：' + passed + ' 通过，' + failed + ' 失败');
if (failed > 0) process.exit(1);
