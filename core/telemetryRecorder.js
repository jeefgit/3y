// 遥测记录器：把 VehicleState 快照流识别为「行车 / 充电 / 停车」三类会话
//
// 数据来源与限制：
// - 小程序只能在前后台运行期间收 BLE 通知（切后台会断开），所以这里做的是
//   「本地 Fleet Telemetry」：前台持续采样，会话结束落库，页面只读历史。
// - 采样只依赖 VehicleState 已解码字段（速度/功率/SOC/续航/档位/位置等），
//   以后接云端同步时，只需在 onSession 回调里上传即可。
//
// 会话判定（带迟滞，避免路口停车被切成多段）：
//   行车：档位 D/R 或车速 > 3km/h          进入 2s，退出 15s
//   充电：charging === true                进入 3s，退出 60s
//   停车：车速 <= 1 且档位 P/N             进入 8s，退出 5s
//   未知/断链：保持当前会话，30s 后才结束（给重连留时间）
'use strict';

const DEFAULT_CFG = {
  TICK_MS: 1000,
  ENTER_MS: { trip: 2000, charge: 3000, park: 8000 },
  EXIT_MS: { trip: 15000, charge: 60000, park: 5000 },
  UNKNOWN_EXIT_MS: 30000,
  MAX_DT_MS: 5000,        // 单次积分最大时间片，防止卡顿/后台恢复造成里程暴涨
  TRIP_MIN_MS: 10000,
  TRIP_MIN_KM: 0.01,
  PARK_MIN_MS: 60000,
  TRACK_MIN_MS: 30000,
  TRACK_MIN_M: 300,
  TRACK_MAX_POINTS: 400,
};

function isNum(v) { return v !== null && v !== undefined && !isNaN(v) && isFinite(v); }
function num(v) { return isNum(v) ? Number(v) : null; }
function round(v, d) {
  if (!isNum(v)) return null;
  const p = Math.pow(10, d === undefined ? 2 : d);
  return Math.round(v * p) / p;
}

function locOf(snap) {
  if (!snap) return null;
  const lat = num(snap.latitude);
  const lon = num(snap.longitude);
  if (lat === null || lon === null) return null;
  return { lat: lat, lon: lon, name: String(snap.locationName || '') };
}

// 粗略球面距离（米），仅用于抽稀轨迹点
function haversineM(a, b) {
  if (!a || !b) return 0;
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const s = Math.sin(dLat / 2) * Math.sin(dLat / 2)
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

class TelemetryRecorder {
  // opts: { vin 或 getVin(), store, onSession, onActive, cfg, now }
  constructor(opts) {
    opts = opts || {};
    this._vin = String(opts.vin || '').trim().toUpperCase();
    this._getVin = typeof opts.getVin === 'function' ? opts.getVin : null;
    this._store = opts.store;
    this._onSession = typeof opts.onSession === 'function' ? opts.onSession : function () {};
    this._onActive = typeof opts.onActive === 'function' ? opts.onActive : function () {};
    this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    this._cfg = Object.assign({}, DEFAULT_CFG, opts.cfg || {});
    this._provider = null;
    this._timer = null;
    this._running = false;

    this._mode = null;         // null | trip | charge | park
    this._session = null;
    this._desired = null;
    this._desiredSince = 0;
    this._lastTickAt = 0;
    this._lastActiveAt = 0;
    this._lastSnap = null;
  }

  get mode() { return this._mode; }
  get session() { return this._session; }

  setVin(vin) {
    const v = String(vin || '').trim().toUpperCase();
    if (!v || v === this._vin) return;
    if (this._session) this._end(this._now(), 'vinChange');
    this._vin = v;
  }

  // 绑定数据源（测试或自定义调用方可直接 tick 驱动，无需真实定时器）
  setProvider(provider) {
    this._provider = typeof provider === 'function' ? provider : this._provider;
  }

  // provider(): 返回 vehicleState.get() 的结构 { snap, fresh, link }
  start(provider) {
    this._provider = typeof provider === 'function' ? provider : this._provider;
    if (this._running) return;
    this._running = true;
    this._lastTickAt = this._now();
    this._timer = setInterval(() => this.tick(), this._cfg.TICK_MS);
  }

  // 切后台：结束当前会话（后台不再收 BLE 数据）
  pause() {
    this.stop('background');
  }

  resume(provider) {
    this.start(provider);
  }

  stop(endedBy) {
    this._running = false;
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    if (this._session) this._end(this._now(), endedBy || 'stop');
    this._desired = null;
    this._desiredSince = 0;
    this._lastTickAt = 0;
  }

  // 主循环：可注入 now 便于测试
  tick(nowOverride) {
    const now = isNum(nowOverride) ? nowOverride : this._now();
    const vs = this._provider ? this._provider() : null;
    if (!vs || !vs.snap) { this._lastTickAt = now; return; }

    const vinNow = this._getVin ? String(this._getVin() || '').trim().toUpperCase() : this._vin;
    if (vinNow && vinNow !== this._vin) {
      if (this._session) this._end(now, 'vinChange');
      this._vin = vinNow;
    }
    this._lastSnap = vs.snap;

    const raw = this._classify(vs);
    if (raw !== this._desired) {
      this._desired = raw;
      this._desiredSince = now;
    }
    const stableMs = now - this._desiredSince;

    if (this._mode !== raw) {
      const delay = this._mode
        ? ((raw === 'unknown' || raw === 'offline')
          ? this._cfg.UNKNOWN_EXIT_MS
          : (this._cfg.EXIT_MS[this._mode] || 0))
        : (this._cfg.ENTER_MS[raw] || 0);
      if (stableMs >= delay) {
        if (this._mode) {
          this._end(now, raw === 'offline' ? 'disconnect' : 'auto');
        }
        if (raw === 'trip' || raw === 'charge' || raw === 'park') {
          this._begin(raw, now, vs.snap);
          this._desired = raw;
          this._desiredSince = now;
        }
      }
    }

    if (this._mode && (raw === this._mode || raw === 'unknown')) {
      this._accumulate(now, vs);
    }
    this._lastTickAt = now;
    this._emitActive(now);
  }

  // ── 会话判定 ──────────────────────────────────────────────────────
  _classify(vs) {
    if (!vs.link || !vs.link.ready) return 'offline';
    const snap = vs.snap || {};
    const fresh = vs.fresh || {};
    const speed = num(snap.speedKmh);
    const gear = snap.gear;
    if ((fresh.gear && (gear === 'D' || gear === 'R'))
      || (fresh.drive && speed !== null && speed > 3)) {
      return 'trip';
    }
    if (fresh.charge && snap.charging === true) return 'charge';
    if (fresh.drive && speed !== null && speed <= 1
      && (!gear || gear === 'P' || gear === 'N')) {
      return 'park';
    }
    return 'unknown';
  }

  _begin(type, now, snap) {
    const s = {
      id: this._vin + '-' + type + '-' + now,
      vin: this._vin,
      type: type,
      startAt: now,
      endAt: null,
      durationMs: 0,
      samples: 0,
      endedBy: 'auto',
      startSoc: round(num(snap.batteryLevel), 0),
      endSoc: round(num(snap.batteryLevel), 0),
      startRangeKm: round(snap.batteryRangeKm, 1),
      endRangeKm: round(snap.batteryRangeKm, 1),
      startLocation: locOf(snap),
      endLocation: locOf(snap),
    };
    if (type === 'trip') {
      s.distanceKm = 0;
      s.maxSpeedKmh = 0;
      s.energyKwh = 0;      // 驱动耗电（正功率积分）
      s.regenKwh = 0;       // 动能回收（负功率积分）
      s.movingMs = 0;
      s.track = [];
    } else if (type === 'charge') {
      s.energyKwh = 0;      // 按充电功率积分
      s.maxPowerKw = 0;
      s.powerSum = 0;
      s.powerSamples = 0;
      s.socAdded = 0;
    } else if (type === 'park') {
      s.lockedAtStart = snap.locked === true;
      s.unlockedDuring = false;
      s.socDrop = 0;
    }
    this._session = s;
    this._mode = type;
    this._lastTickAt = now;
  }

  _accumulate(now, vs) {
    const s = this._session;
    if (!s) return;
    const snap = vs.snap || {};
    const fresh = vs.fresh || {};
    const dt = Math.max(0, Math.min(now - this._lastTickAt, this._cfg.MAX_DT_MS));
    if (dt <= 0) return;
    s.samples++;

    if (fresh.battery) {
      const soc = num(snap.batteryLevel);
      if (soc !== null) s.endSoc = round(soc, 0);
      const range = num(snap.batteryRangeKm);
      if (range !== null) s.endRangeKm = round(range, 1);
    }
    if (fresh.location) {
      const loc = locOf(snap);
      if (loc) s.endLocation = loc;
    }

    if (s.type === 'trip') {
      const speed = num(snap.speedKmh);
      if (fresh.drive && speed !== null) {
        const v = Math.max(0, speed);
        s.distanceKm += v * dt / 3600000;
        if (v > s.maxSpeedKmh) s.maxSpeedKmh = v;
        if (v > 1) s.movingMs += dt;
      }
      const power = num(snap.motorPowerKw);
      if (fresh.drive && power !== null) {
        if (power >= 0) s.energyKwh += power * dt / 3600000;
        else s.regenKwh += (-power) * dt / 3600000;
      }
      this._maybeTrack(now, snap, fresh.location);
    } else if (s.type === 'charge') {
      const power = num(snap.chargePowerKw);
      if (fresh.charge && power !== null && power > 0) {
        s.energyKwh += power * dt / 3600000;
        s.powerSum += power;
        s.powerSamples++;
        if (power > s.maxPowerKw) s.maxPowerKw = power;
      }
    } else if (s.type === 'park') {
      if (fresh.doors && snap.locked === false) s.unlockedDuring = true;
    }
  }

  _maybeTrack(now, snap, freshLocation) {
    const s = this._session;
    if (!s || s.type !== 'trip' || !freshLocation) return;
    const loc = locOf(snap);
    if (!loc) return;
    const speed = num(snap.speedKmh);
    const last = s.track.length ? s.track[s.track.length - 1] : null;
    const dueTime = !last || (now - last.t) >= this._cfg.TRACK_MIN_MS;
    const dueDist = !last || haversineM(last, loc) >= this._cfg.TRACK_MIN_M;
    if (!dueTime && !dueDist) return;
    s.track.push({
      t: now,
      lat: round(loc.lat, 6),
      lon: round(loc.lon, 6),
      speed: round(speed, 1),
      soc: num(snap.batteryLevel),
    });
    if (s.track.length > this._cfg.TRACK_MAX_POINTS) {
      s.track.splice(0, s.track.length - this._cfg.TRACK_MAX_POINTS);
    }
  }

  _end(now, endedBy) {
    const s = this._session;
    if (!s) {
      this._session = null;
      this._mode = null;
      return;
    }
    const durationMs = Math.max(0, now - s.startAt);
    s.endAt = now;
    s.durationMs = durationMs;
    s.endedBy = endedBy || 'auto';

    // 结束时以最后一次快照补全 SOC/续航
    const snap = this._lastSnap;
    if (snap) {
      if (num(snap.batteryLevel) !== null) s.endSoc = round(num(snap.batteryLevel), 0);
      if (num(snap.batteryRangeKm) !== null) s.endRangeKm = round(snap.batteryRangeKm, 1);
      const loc = locOf(snap);
      if (loc) s.endLocation = loc;
    }

    if (s.type === 'trip') {
      s.distanceKm = round(s.distanceKm, 2);
      s.energyKwh = round(s.energyKwh, 2);
      s.regenKwh = round(s.regenKwh, 2);
      s.netEnergyKwh = round(s.energyKwh - s.regenKwh, 2);
      s.maxSpeedKmh = round(s.maxSpeedKmh, 1);
      const hours = durationMs / 3600000;
      s.avgSpeedKmh = hours > 0 ? round(s.distanceKm / hours, 1) : 0;
      s.movingAvgSpeedKmh = s.movingMs > 0 ? round(s.distanceKm / (s.movingMs / 3600000), 1) : 0;
      s.energyPer100Km = s.distanceKm > 0 ? round(s.netEnergyKwh / s.distanceKm * 100, 1) : null;
      if (durationMs < this._cfg.TRIP_MIN_MS && s.distanceKm < this._cfg.TRIP_MIN_KM) {
        this._reset();
        return; // 太短的挪车不记
      }
    } else if (s.type === 'charge') {
      s.energyKwh = round(s.energyKwh, 2);
      s.maxPowerKw = round(s.maxPowerKw, 1);
      s.avgPowerKw = s.powerSamples > 0 ? round(s.powerSum / s.powerSamples, 1) : 0;
      s.powerSum = undefined;
      s.powerSamples = undefined;
      if (s.startSoc !== null && s.endSoc !== null) {
        s.socAdded = Math.max(0, s.endSoc - s.startSoc);
      }
      // 积分值异常（功率缺失）时，用 62kWh 电池估算兜底
      if (!(s.energyKwh > 0) && s.socAdded > 0) {
        s.energyKwh = round(s.socAdded / 100 * 62, 2);
        s.estimated = true;
      }
    } else if (s.type === 'park') {
      if (s.startSoc !== null && s.endSoc !== null) {
        s.socDrop = Math.max(0, s.startSoc - s.endSoc);
      }
      if (durationMs < this._cfg.PARK_MIN_MS) {
        this._reset();
        return; // 短暂停留不记
      }
    }

    this._reset();
    if (this._store) this._store.append(this._vin, s.type, s);
    try { this._onSession(s); } catch (e) { /* 订阅者异常不影响记录 */ }
  }

  _reset() {
    this._session = null;
    this._mode = null;
  }

  _emitActive(now) {
    if (!this._onActive) return;
    if (now - this._lastActiveAt < 1000) return;
    this._lastActiveAt = now;
    const s = this._session;
    if (!s) { this._onActive(null); return; }
    const info = {
      type: s.type,
      startAt: s.startAt,
      durationMs: Math.max(0, now - s.startAt),
      distanceKm: s.type === 'trip' ? round(s.distanceKm, 2) : null,
      soc: s.endSoc,
      powerKw: s.type === 'charge' ? num(this._lastSnap && this._lastSnap.chargePowerKw) : null,
    };
    try { this._onActive(info); } catch (e) { /* 忽略 */ }
  }
}

module.exports = { TelemetryRecorder, DEFAULT_CFG, locOf, haversineM };
