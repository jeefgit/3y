// 遥测记录存储：按 VIN 分库，本地持久化（wx storage），滚动保留最近记录
// 设计目标：
// - 纯逻辑可脱离小程序运行（测试注入内存 storage）
// - 单 VIN 一个 key，避免 key 数量膨胀；写入前做容量裁剪
// - trip / charge / park 三类记录共用一套 API
'use strict';

const PREFIX = 'telemetry:v1:';
const VERSION = 1;
const TYPES = ['trip', 'charge', 'park'];
const COLL = { trip: 'trips', charge: 'charges', park: 'parks' };
// 滚动保留条数：按 1 小时/条估算，足够覆盖数周历史
const CAPS = { trip: 200, charge: 100, park: 200 };
// 单 VIN 记录上限（字节）：wx storage 单 key 上限 1MB，这里留出余量
const LIMIT_BYTES = 900 * 1024;

// 默认 storage：小程序环境用 wx 同步接口，其他环境退回内存
const MEM = {};
function defaultStorage() {
  if (typeof wx !== 'undefined' && wx && typeof wx.getStorageSync === 'function') {
    return {
      get(key) { return wx.getStorageSync(key); },
      set(key, value) { wx.setStorageSync(key, value); },
      remove(key) { wx.removeStorageSync(key); },
    };
  }
  return {
    get(key) { return MEM[key]; },
    set(key, value) { MEM[key] = value; },
    remove(key) { delete MEM[key]; },
  };
}

function emptyDb() {
  return { version: VERSION, trips: [], charges: [], parks: [], updatedAt: 0 };
}

function normalizeDb(raw) {
  let db = raw;
  if (typeof db === 'string') {
    try { db = JSON.parse(db); } catch (e) { db = null; }
  }
  if (!db || typeof db !== 'object') return emptyDb();
  const out = emptyDb();
  for (const t of TYPES) {
    const coll = COLL[t];
    out[coll] = Array.isArray(db[coll]) ? db[coll] : [];
  }
  out.updatedAt = Number(db.updatedAt) || 0;
  return out;
}

function round(v, digits) {
  if (v === null || v === undefined || isNaN(v) || !isFinite(v)) return null;
  const p = Math.pow(10, digits === undefined ? 2 : digits);
  return Math.round(v * p) / p;
}

class TelemetryStore {
  // opts: { storage, prefix, caps, limitBytes }
  constructor(opts) {
    opts = opts || {};
    this._storage = opts.storage || defaultStorage();
    this._prefix = opts.prefix || PREFIX;
    this._caps = opts.caps || CAPS;
    this._limitBytes = opts.limitBytes || LIMIT_BYTES;
  }

  key(vin) {
    return this._prefix + (String(vin || '').trim().toUpperCase() || 'UNKNOWN');
  }

  load(vin) {
    const key = this.key(vin);
    let raw;
    try { raw = this._storage.get(key); } catch (e) { raw = null; }
    return normalizeDb(raw);
  }

  save(vin, db) {
    const key = this.key(vin);
    const out = normalizeDb(db);
    out.updatedAt = Date.now();
    // 容量裁剪：先按条数，再按字节（超限时从最旧记录开始丢）
    for (const t of TYPES) out[COLL[t]] = out[COLL[t]].slice(0, this._caps[t]);
    this._trimBytes(out);
    try {
      this._storage.set(key, out);
    } catch (e) {
      // 空间不足：激进裁剪后重试一次
      this._trimBytes(out, true);
      try { this._storage.set(key, out); } catch (e2) { /* 放弃，避免阻塞主流程 */ }
    }
    return out;
  }

  // 追加一条会话（同类按时间倒序），返回保存后的记录
  append(vin, type, session) {
    const coll = COLL[type];
    if (!coll || !session) return null;
    const db = this.load(vin);
    db[coll].unshift(session);
    this.save(vin, db);
    return session;
  }

  list(vin, type) {
    const coll = COLL[type];
    if (!coll) return [];
    return this.load(vin)[coll].slice();
  }

  remove(vin, type, id) {
    const coll = COLL[type];
    if (!coll) return false;
    const db = this.load(vin);
    const before = db[coll].length;
    db[coll] = db[coll].filter(function (s) { return s && s.id !== id; });
    if (db[coll].length === before) return false;
    this.save(vin, db);
    return true;
  }

  clear(vin, type) {
    const db = this.load(vin);
    if (!type) {
      for (const t of TYPES) db[COLL[t]] = [];
    } else if (COLL[type]) {
      db[COLL[type]] = [];
    }
    this.save(vin, db);
  }

  // 汇总统计（页面顶部用）
  stats(vin) {
    const db = this.load(vin);
    const out = {};
    const trips = db.trips;
    out.trip = {
      count: trips.length,
      distanceKm: round(trips.reduce(function (a, s) { return a + (Number(s.distanceKm) || 0); }, 0), 1),
      durationMs: trips.reduce(function (a, s) { return a + (Number(s.durationMs) || 0); }, 0),
      energyKwh: round(trips.reduce(function (a, s) { return a + (Number(s.energyKwh) || 0); }, 0), 1),
    };
    const charges = db.charges;
    out.charge = {
      count: charges.length,
      energyKwh: round(charges.reduce(function (a, s) { return a + (Number(s.energyKwh) || 0); }, 0), 1),
      durationMs: charges.reduce(function (a, s) { return a + (Number(s.durationMs) || 0); }, 0),
    };
    const parks = db.parks;
    out.park = {
      count: parks.length,
      durationMs: parks.reduce(function (a, s) { return a + (Number(s.durationMs) || 0); }, 0),
      socDrop: round(parks.reduce(function (a, s) { return a + (Number(s.socDrop) || 0); }, 0), 0),
    };
    return out;
  }

  byteSize(vin) {
    const db = this.load(vin);
    try { return JSON.stringify(db).length; } catch (e) { return 0; }
  }

  _trimBytes(db, aggressive) {
    let size = 0;
    try { size = JSON.stringify(db).length; } catch (e) { return; }
    const limit = aggressive ? Math.floor(this._limitBytes * 0.6) : this._limitBytes;
    if (size <= limit) return;
    // 每轮删掉最旧的一条「停车 → 充电 → 行车」记录，再重新估算
    let guard = 1000;
    while (size > limit && guard-- > 0) {
      let oldest = null;
      let oldestKey = '';
      for (const t of TYPES) {
        const arr = db[COLL[t]];
        const last = arr.length ? arr[arr.length - 1] : null;
        if (last && (!oldest || (Number(last.startAt) || 0) < (Number(oldest.startAt) || 0))) {
          oldest = last;
          oldestKey = COLL[t];
        }
      }
      if (!oldest) break;
      db[oldestKey].pop();
      try { size = JSON.stringify(db).length; } catch (e) { break; }
    }
  }
}

module.exports = {
  TelemetryStore,
  TYPES,
  COLL,
  CAPS,
  PREFIX,
  round,
};
