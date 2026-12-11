// BLE 链路层：扫描（广播名精确匹配）→ 连接 → 服务/特征发现 → 订阅 Notify
// 发送封装：writeType='write' 强制带响应 + MTU-3 分片；断线自动重连
'use strict';

const { UUID, CFG } = require('../config/index');
const { advertisedNamesFromVin, isTeslaAdvertisedName } = require('./advertisedName');
const { toHex } = require('../utils/bytes');

const STATE = {
  IDLE: 'idle',
  SCANNING: 'scanning',
  CONNECTING: 'connecting',
  READY: 'ready',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
};

// wx API Promise 化
function wxp(fn, opts) {
  return new Promise((resolve, reject) => {
    fn(Object.assign({}, opts || {}, {
      success: resolve,
      fail: (err) => reject(new Error(err && err.errMsg ? err.errMsg : 'wx api fail')),
    }));
  });
}

function uuidNorm(u) {
  return String(u || '').toUpperCase();
}

// 后台/异常场景下 wx API 可能一直不回调，挂一个超时兜底，保证流程能继续往下走
function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve();
    }, ms);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    promise.then(finish, finish);
  });
}

// 广播名比较：忽略大小写和空格（不同平台可能把 "Tesla 571213" 读成 "Tesla571213"）
function nameNorm(n) {
  return String(n || '').replace(/\s+/g, '').toUpperCase();
}

// 真车旧命名最后一位可能是 C/R/D/P，按前 17 位匹配
function isLegacyName(n) {
  return /^S[0-9A-F]{16}[CRDP]$/.test(n);
}

function nameMatches(name, targets) {
  const n = nameNorm(name);
  if (!n) return false;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    if (n === t) return true;
    if (isLegacyName(n) && isLegacyName(t) && n.slice(0, 17) === t.slice(0, 17)) return true;
  }
  return false;
}

class BleLink {
  constructor() {
    this._listeners = {};
    this._state = STATE.IDLE;
    this._vin = null;
    this._deviceId = null;
    this._writeCharId = null;
    this._notifyCharId = null;
    this._chunkSize = 20; // ATT 默认 MTU 23 → 20 字节载荷
    this._gen = 0; // 代际计数：断开后旧异步流程全部作废
    this._wantDisconnect = false;
    this._globalHooksInstalled = false;
    this._reconnectTimer = null;
    this._rxBytes = 0;
    this._txBytes = 0;
    this._rxFrames = 0;
    this._txFrames = 0;
    this._scanCancel = null;
    this._manualDeviceId = null; // 用户手动选择的设备，断线重连时优先直连
    this._lastRxAt = 0;          // 最近一次收到 notify 字节的时间戳
    this._rxWatchdogTimer = null;
    this._rxWatchdogIntervalMs = 2000;  // 每 2s 检查一次
    this._rxWatchdogDeadMs = 5000;      // 5s 没收到字节 → 认定链路死了
  }

  on(event, cb) {
    (this._listeners[event] = this._listeners[event] || []).push(cb);
    return this;
  }

  emit(event, data) {
    const cbs = this._listeners[event] || [];
    for (let i = 0; i < cbs.length; i++) {
      try { cbs[i](data); } catch (e) { /* 监听器异常不影响链路 */ }
    }
  }

  get state() { return this._state; }
  get deviceId() { return this._deviceId; }
  get chunkSize() { return this._chunkSize; }
  get stats() {
    return { rxFrames: this._rxFrames, rxBytes: this._rxBytes, txFrames: this._txFrames, txBytes: this._txBytes };
  }

  _setState(state, detail) {
    this._state = state;
    this.emit('state', { state, detail: detail || '' });
    this.emit('log', '[state] ' + state + (detail ? ' ' + detail : ''));
    // 链路就绪期间开启接收看门狗；离开就绪态立即停掉，避免误判
    if (state === STATE.READY) {
      this._startRxWatchdog();
    } else {
      this._stopRxWatchdog();
    }
  }

  _startRxWatchdog() {
    this._stopRxWatchdog();
    this._lastRxAt = Date.now();
    this._rxWatchdogTimer = setInterval(() => {
      if (this._state !== STATE.READY) return;
      if (this._wantDisconnect) return;
      const elapsed = Date.now() - this._lastRxAt;
      if (elapsed > this._rxWatchdogDeadMs) {
        this._log('[watchdog] ' + (elapsed / 1000).toFixed(1) + 's 未收到 notify，链路疑似断开，主动重连');
        this._gen++;
        this._deviceId = null;
        this._stopRxWatchdog();
        this._setState(STATE.RECONNECTING, '链路超时（' + (elapsed / 1000).toFixed(0) + 's 无响应）');
        this._scheduleReconnect();
      }
    }, this._rxWatchdogIntervalMs);
  }

  _stopRxWatchdog() {
    if (this._rxWatchdogTimer) {
      clearInterval(this._rxWatchdogTimer);
      this._rxWatchdogTimer = null;
    }
  }

  _log(msg) {
    this.emit('log', msg);
  }

  // ── 适配器与全局监听 ──────────────────────────────────────────────
  async _ensureAdapter() {
    try {
      await wxp(wx.openBluetoothAdapter);
    } catch (e) {
      throw new Error('蓝牙适配器打开失败（检查手机蓝牙是否已开启）: ' + e.message);
    }
    if (!this._globalHooksInstalled) {
      this._globalHooksInstalled = true;
      // 断开时 closeBluetoothAdapter 会让部分平台丢掉全局监听；重连后先摘旧监听
      // 再注册一次，避免“连上了但收不到任何 notify”导致握手无限重试。
      if (typeof wx.offBLEConnectionStateChange === 'function') {
        try { wx.offBLEConnectionStateChange(); } catch (e) { /* 忽略 */ }
      }
      if (typeof wx.offBLECharacteristicValueChange === 'function') {
        try { wx.offBLECharacteristicValueChange(); } catch (e) { /* 忽略 */ }
      }
      wx.onBLEConnectionStateChange((res) => this._onConnState(res));
      wx.onBLECharacteristicValueChange((res) => this._onNotify(res));
    }
  }

  _onConnState(res) {
    if (res.deviceId !== this._deviceId) return;
    if (res.connected) return;
    if (this._wantDisconnect) return;
    this._gen++; // 作废在途异步流程
    this._deviceId = null;
    this._setState(STATE.RECONNECTING, '连接意外断开');
    this._scheduleReconnect();
  }

  _onNotify(res) {
    if (!res.value) return;
    // 未就绪（断开/重连中）或来自旧设备的迟到通知，不能喂给当前会话的解析器
    if (this._state !== STATE.READY) return;
    if (this._deviceId && res.deviceId && res.deviceId !== this._deviceId) return;
    const bytes = new Uint8Array(res.value);
    this._rxBytes += bytes.length;
    this._rxFrames += 1;
    this._lastRxAt = Date.now(); // 喂狗：收到字节即视为链路活着
    this.emit('bytes', bytes);
  }

  // ── 扫描 ──────────────────────────────────────────────────────────
  _stopScan() {
    wxp(wx.stopBluetoothDevicesDiscovery).catch(() => {});
  }

  // 当前 VIN 对应的候选广播名（VIN 推导名 + 可选的 BLE_NAME 手动名）
  _targetNamesFor(vin) {
    const names = advertisedNamesFromVin(vin);
    const extra = String(CFG.BLE_NAME || '').trim();
    if (extra) {
      const n = nameNorm(extra);
      if (!names.some((x) => nameNorm(x) === n)) names.unshift(extra);
    }
    return names;
  }

  // 供界面展示“正在找哪些广播名”
  targetNamesFor(vin) {
    return this._targetNamesFor(vin);
  }

  // 扫描附近的 BLE 设备供界面手动选择：只保留特斯拉车机（按广播名判断），
  // 过滤掉耳机、手表、定位信标等无关设备。onUpdate(list) 会在扫描过程中反复回调，
  // list 项：{ deviceId, name, localName, displayName, RSSI, suggested }
  async scanDevices(vin, timeoutMs, onUpdate) {
    await this._ensureAdapter();
    const targets = this._targetNamesFor(vin);
    const found = new Map();
    let lastEmit = 0;

    // 固定按名称排序：RSSI 每次广播都会变，若参与排序列表会不停跳动。
    // 名称相同时再用 deviceId 兜底，保证顺序稳定。
    const nameKeyOf = (d) => String(d.displayName || d.localName || d.name || '').trim().toLowerCase();
    const sortList = () => Array.from(found.values()).sort((a, b) => {
      const ka = nameKeyOf(a);
      const kb = nameKeyOf(b);
      if (ka !== kb) return ka < kb ? -1 : 1;
      return String(a.deviceId).localeCompare(String(b.deviceId));
    });

    const emit = (force) => {
      if (!onUpdate) return;
      const now = Date.now();
      if (!force && now - lastEmit < 400) return;
      lastEmit = now;
      onUpdate(sortList());
    };

    const collect = (devices) => {
      let changed = false;
      for (let i = 0; i < devices.length; i++) {
        const d = devices[i];
        if (!d || !d.deviceId) continue;
        if (d.connectable === false) continue;
        const prev = found.get(d.deviceId);
        // 后续广播可能只带其中一项，合并而不是覆盖，避免名字闪一下又消失
        const name = d.name || (prev && prev.name) || '';
        const localName = d.localName || (prev && prev.localName) || '';
        if (!name && !localName) continue; // 未命名设备无法在界面上识别
        // 只保留特斯拉车机；targets 额外包含 config.BLE_NAME 自定义名，避免误伤模拟器
        const isTesla = isTeslaAdvertisedName(name) || isTeslaAdvertisedName(localName)
          || nameMatches(name, targets) || nameMatches(localName, targets);
        if (!isTesla) continue;
        const suggested = nameMatches(name, targets) || nameMatches(localName, targets);
        found.set(d.deviceId, {
          deviceId: d.deviceId,
          name: name,
          localName: localName,
          displayName: localName || name,
          RSSI: typeof d.RSSI === 'number' ? d.RSSI : -127,
          suggested: suggested || !!(prev && prev.suggested),
        });
        changed = true;
      }
      if (changed) emit(false);
    };

    this._log('[scan] 扫描附近特斯拉 BLE 设备（目标名 ' + targets.join(' / ') + '）');
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._scanCancel = null;
        wx.offBluetoothDeviceFound();
        this._stopScan();
        fn(arg);
      };
      const timer = setTimeout(() => {
        emit(true);
        finish(resolve, sortList());
      }, timeoutMs);

      this._scanCancel = () => finish(resolve, sortList());

      wx.onBluetoothDeviceFound((res) => {
        collect((res && res.devices) || []);
      });

      wxp(wx.startBluetoothDevicesDiscovery, { allowDuplicatesKey: true })
        .then(() => wxp(wx.getBluetoothDevices).catch(() => null))
        .then((res) => {
          if (res) collect(res.devices || []);
        })
        .catch((e) => finish(reject, e));
    });
  }

  // 界面取消/选中设备时立即结束扫描
  stopScanNow() {
    if (this._scanCancel) this._scanCancel();
    else this._stopScan();
  }

  async _scan(targetNames, timeoutMs) {
    const targets = (Array.isArray(targetNames) ? targetNames : [targetNames])
      .map(nameNorm).filter(Boolean);
    const seen = Object.create(null);
    // 本次扫描期间真正收到过广播的设备。iOS 重新打开适配器后，缓存里的旧
    // deviceId 可能已失效，直接连会一直等到系统超时；必须重新发现后再连。
    const fresh = Object.create(null);
    this._log('[scan] 目标广播名: ' + targets.join(' 或 '));

    const noteSeen = (devices) => {
      for (let i = 0; i < devices.length; i++) {
        const d = devices[i] || {};
        const k1 = nameNorm(d.name || '');
        const k2 = nameNorm(d.localName || '');
        if (k1 && !seen[k1]) seen[k1] = true;
        if (k2 && !seen[k2]) seen[k2] = true;
      }
    };

    // 只匹配本次扫描新发现的设备，忽略适配器缓存的旧结果
    const findFresh = (devices) => {
      for (let i = 0; i < devices.length; i++) {
        const d = devices[i];
        if (!d || !d.deviceId || !fresh[d.deviceId]) continue;
        // 微信的 name 可能是缓存/车机自定义名，localName 才是广播名，两者都要检查
        const name = d.name || '';
        const localName = d.localName || '';
        if (nameMatches(name, targets) || nameMatches(localName, targets)) return d;
      }
      return null;
    };

    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._scanCancel = null;
        wx.offBluetoothDeviceFound();
        this._stopScan();
        fn(arg);
      };
      const timer = setTimeout(() => {
        const nearby = Object.keys(seen).filter(Boolean).slice(0, 15);
        let hint = nearby.length
          ? '；附近设备广播名: ' + nearby.join(', ')
          : '；未收到任何带名称的 BLE 广播（检查手机蓝牙/定位权限，或车辆是否在范围内）';
        // 收到疑似特斯拉广播名但与 VIN 推导名不一致 → 基本可以判定 VIN 配置不是这辆车
        const teslaLike = nearby.filter((n) => /^TESLA/.test(n) || /^S[0-9A-F]{17}$/.test(n));
        if (teslaLike.length) {
          hint += '；检测到疑似特斯拉广播名 ' + teslaLike.join(', ')
            + '，但与当前 VIN 推导的 ' + targets.join(' / ')
            + ' 不一致，请确认 VIN 是这辆真车的 VIN';
        }
        finish(reject, new Error('扫描超时（' + timeoutMs / 1000 + 's），未发现 '
          + targets.join(' 或 ') + hint));
      }, timeoutMs);

      this._scanCancel = () => finish(resolve, null);

      // 先注册监听再开扫描，避免漏掉扫描启动瞬间上报的设备
      wx.onBluetoothDeviceFound((res) => {
        const devices = (res && res.devices) || [];
        for (let i = 0; i < devices.length; i++) {
          const d = devices[i];
          if (d && d.deviceId) fresh[d.deviceId] = true;
        }
        noteSeen(devices);
        const dev = findFresh(devices);
        if (dev) finish(resolve, dev);
      });

      // 不做 services 过滤：真车通常不在广播包里携带 0211 服务 UUID，
      // 只有模拟器（BLESS/Bumble）会把 0211 放进广播包，过滤会导致真车永远搜不到。
      wxp(wx.startBluetoothDevicesDiscovery, { allowDuplicatesKey: true })
        .then(() => wxp(wx.getBluetoothDevices).catch(() => null))
        .then((res) => {
          // 缓存只用来补全超时提示，不用来直接发起连接
          if (res) noteSeen(res.devices || []);
        })
        .catch((e) => finish(reject, e));
    });
  }

  // ── 服务 / 特征发现 ───────────────────────────────────────────────
  async _discover() {
    const svcsRes = await wxp(wx.getBLEDeviceServices, { deviceId: this._deviceId });
    const services = svcsRes.services || [];
    const svc = services.find((s) => uuidNorm(s.uuid) === uuidNorm(UUID.SERVICE)) ||
      services.find((s) => uuidNorm(s.uuid).indexOf('0211') >= 0);
    if (!svc) throw new Error('未找到 Tesla 服务 0211（发现服务数=' + services.length + '）');
    this._serviceId = svc.uuid;

    const charsRes = await wxp(wx.getBLEDeviceCharacteristics, {
      deviceId: this._deviceId,
      serviceId: this._serviceId,
    });
    const chars = charsRes.characteristics || [];
    const writeChar = chars.find((c) => uuidNorm(c.uuid).indexOf('0212') >= 0 && c.properties && c.properties.write);
    const notifyChar = chars.find((c) => uuidNorm(c.uuid).indexOf('0213') >= 0 && c.properties && (c.properties.notify || c.properties.indicate));
    if (!writeChar) throw new Error('未找到可写特征 0212');
    if (!notifyChar) throw new Error('未找到通知特征 0213');
    this._writeCharId = writeChar.uuid;
    this._notifyCharId = notifyChar.uuid;
    this._log('[gatt] write=' + writeChar.uuid + ' notify=' + notifyChar.uuid);
  }

  // ── MTU ───────────────────────────────────────────────────────────
  async _negotiateMtu() {
    let lastErr = null;
    // 逐档尝试：MTU_TARGET 起，每档 -MTU_STEP，直到 MTU_MIN。部分平台对所有档位
    // 都不支持，但个别 ROM 只拒绝偏大的值，下调后能成功，所以不首个失败就放弃。
    for (let mtu = CFG.MTU_TARGET; mtu >= CFG.MTU_MIN; mtu -= CFG.MTU_STEP) {
      try {
        await wxp(wx.setBLEMTU, { deviceId: this._deviceId, mtu });
        this._chunkSize = mtu - 3;
        this._log('[mtu] 协商成功 mtu=' + mtu + ' 分片=' + this._chunkSize + 'B');
        return;
      } catch (e) {
        lastErr = e;
      }
    }

    // 所有档位都失败：读取系统已协商的实际 MTU（iOS 可能不支持该接口）
    const sysMtu = await this._readMtu();
    if (sysMtu > CFG.MTU_MIN) {
      this._chunkSize = sysMtu - 3;
      this._log('[mtu] setBLEMTU 全部失败，读取系统 mtu=' + sysMtu + ' 分片=' + this._chunkSize + 'B');
      return;
    }

    // 读不到就按常见自动协商值兜底，不再直接回退 20B；
    // 若实际 MTU 更小，send() 会在首片写入失败时自动降档。
    this._chunkSize = CFG.MTU_FALLBACK - 3;
    this._log('[mtu] setBLEMTU/getBLEMTU 不可用，按 mtu=' + CFG.MTU_FALLBACK +
      ' 兜底，分片=' + this._chunkSize + 'B: ' + (lastErr ? lastErr.message : ''));
  }

  _readMtu() {
    return new Promise((resolve) => {
      if (typeof wx.getBLEMTU !== 'function') return resolve(0);
      wx.getBLEMTU({
        deviceId: this._deviceId,
        success: (res) => resolve(Number(res && res.mtu) || 0),
        fail: () => resolve(0),
      });
    });
  }

  // ── 订阅 ──────────────────────────────────────────────────────────
  async _subscribe() {
    await wxp(wx.notifyBLECharacteristicValueChange, {
      deviceId: this._deviceId,
      serviceId: this._serviceId,
      characteristicId: this._notifyCharId,
      state: true,
    });
    this._log('[gatt] notify 已订阅');
  }

  // ── 连接主流程 ────────────────────────────────────────────────────
  async connect(vin) {
    if (this._state === STATE.READY || this._state === STATE.CONNECTING) {
      throw new Error('当前已在连接流程中');
    }
    this._wantDisconnect = false;
    const gen = ++this._gen;
    clearTimeout(this._reconnectTimer); // 取消挂起的重连，避免并发两条连接流程
    vin = String(vin || '').trim().toUpperCase();
    this._vin = vin;
    this._manualDeviceId = null;
    const targetNames = this._targetNamesFor(vin);
    this._setState(STATE.SCANNING, '按广播名查找 ' + targetNames.join(' / '));
    try {
      await this._ensureAdapter();
      const dev = await this._scan(targetNames, CFG.CONNECT_TIMEOUT_MS);
      if (gen !== this._gen) return;
      // 扫描被 stopScanNow 主动取消：不算失败，安静收尾
      if (!dev) { this._setState(STATE.IDLE, '扫描已取消'); return; }
      this._deviceId = dev.deviceId;
      this._setState(STATE.CONNECTING, 'deviceId=' + dev.deviceId);
      await wxp(wx.createBLEConnection, { deviceId: dev.deviceId, timeout: 2000 });
      if (gen !== this._gen) return;
      await this._discover();
      await this._negotiateMtu();
      await this._subscribe();
      if (gen !== this._gen) return;
      this._setState(STATE.READY, '分片=' + this._chunkSize + 'B');
    } catch (e) {
      if (gen !== this._gen) return;
      await this._cleanupDevice();
      this._setState(STATE.ERROR, e.message);
      throw e;
    }
  }

  // 直接连接界面上选中的设备（跳过按广播名扫描）。
  // 真车广播名可能被系统替换成车机自定义名称，按名匹配不可靠时用这条路径。
  async connectDevice(deviceId, vin) {
    if (!deviceId) throw new Error('未选择设备');
    if (this._state === STATE.READY || this._state === STATE.CONNECTING) {
      throw new Error('当前已在连接流程中');
    }
    this.stopScanNow(); // 结束可能仍在进行的扫描
    // 部分 Android ROM 在 stopBluetoothDevicesDiscovery 尚未完成时发起连接会报错，
    // 留一点时间让扫描真正停止。
    await new Promise((resolve) => setTimeout(resolve, 200));
    this._wantDisconnect = false;
    const gen = ++this._gen;
    clearTimeout(this._reconnectTimer);
    this._vin = String(vin || '').trim().toUpperCase();
    this._manualDeviceId = deviceId;
    this._deviceId = deviceId;
    this._setState(STATE.CONNECTING, 'deviceId=' + deviceId);
    try {
      await this._ensureAdapter();
      if (gen !== this._gen) return;
      await wxp(wx.createBLEConnection, { deviceId: deviceId, timeout: 2000 });
      if (gen !== this._gen) return;
      await this._discover();
      await this._negotiateMtu();
      await this._subscribe();
      if (gen !== this._gen) return;
      this._setState(STATE.READY, '手动选择 分片=' + this._chunkSize + 'B');
    } catch (e) {
      if (gen !== this._gen) return;
      await this._cleanupDevice();
      this._setState(STATE.ERROR, e.message);
      throw e;
    }
  }

  // 关闭失败的那条连接，并等关闭真正完成再让流程继续。
  // 上一次连接请求还没收尾就发新的，iOS 会继续等到超时。
  async _cleanupDevice() {
    const id = this._deviceId;
    this._deviceId = null;
    if (id) {
      try {
        await withTimeout(wxp(wx.closeBLEConnection, { deviceId: id }), 1000);
      } catch (e) { /* 忽略 */ }
    }
    clearTimeout(this._reconnectTimer);
  }

  // ── 自动重连 ──────────────────────────────────────────────────────
  _scheduleReconnect() {
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      if (this._wantDisconnect) return;
      this._reconnectOnce().catch((e) => {
        this._log('[reconnect] 失败: ' + e.message);
        if (!this._wantDisconnect) this._scheduleReconnect();
      });
    }, CFG.RECONNECT_INTERVAL_MS);
  }

  async _reconnectOnce() {
    const gen = ++this._gen;
    // 手动选择过设备时优先直连（真车广播名可能不是 VIN 推导名，按名扫描会失败）
    if (this._manualDeviceId) {
      this._setState(STATE.RECONNECTING, '重连上次选择的设备');
      try {
        await this._ensureAdapter();
        if (gen !== this._gen) return;
        this._deviceId = this._manualDeviceId;
        await wxp(wx.createBLEConnection, { deviceId: this._manualDeviceId, timeout: 2000 });
        if (gen !== this._gen) return;
        await this._discover();
        await this._negotiateMtu();
        await this._subscribe();
        if (gen !== this._gen) return;
        this._setState(STATE.READY, '重连成功 分片=' + this._chunkSize + 'B');
        return;
      } catch (e) {
        if (gen !== this._gen) return;
        this._log('[reconnect] 直连失败，改为按广播名扫描: ' + e.message);
        this._deviceId = null;
      }
    }
    const targetNames = this._targetNamesFor(this._vin);
    this._setState(STATE.RECONNECTING, '重试扫描 ' + targetNames.join(' / '));
    await this._ensureAdapter();
    const dev = await this._scan(targetNames, CFG.CONNECT_TIMEOUT_MS);
    if (gen !== this._gen) return;
    if (!dev) return; // 扫描被主动取消，停止本轮重连
    this._deviceId = dev.deviceId;
    await wxp(wx.createBLEConnection, { deviceId: dev.deviceId, timeout: 2000 });
    if (gen !== this._gen) return;
    await this._discover();
    await this._negotiateMtu();
    await this._subscribe();
    if (gen !== this._gen) return;
    this._setState(STATE.READY, '重连成功 分片=' + this._chunkSize + 'B');
  }

  // ── 发送（带响应写 + MTU-3 分片）─────────────────────────────────
  async send(bytes) {
    if (this._state !== STATE.READY || !this._deviceId) {
      throw new Error('链路未就绪，无法发送');
    }
    let payload = bytes;
    if (payload instanceof ArrayBuffer) payload = new Uint8Array(payload);
    if (!payload || payload.length === 0) throw new Error('拒绝发送空帧');
    // 分片写入。setBLEMTU 不可用时兜底值可能大于实际 MTU，
    // 首片失败就减半分片重试，最低回到 20B，避免整条链路不可用。
    for (;;) {
      const chunkSize = this._chunkSize;
      const chunks = Math.max(1, Math.ceil(payload.length / chunkSize));
      //this._log('[tx] ' + payload.length + 'B → ' + chunks + ' 包（单片 ≤' + chunkSize + 'B）');
      let idx = 0;
      try {
        for (let off = 0; off < payload.length; off += chunkSize, idx++) {
          const part = payload.subarray(off, Math.min(off + chunkSize, payload.length));
          await this._writeOnce(part, idx, chunks);
        }
        break;
      } catch (e) {
        // 只有首片失败才说明这一帧一点都没写进去，降档重发是安全的
        if (idx === 0 && chunkSize > 20) {
          this._chunkSize = Math.max(20, Math.floor(chunkSize / 2));
          this._log('[mtu] 首片 ' + chunkSize + 'B 写入失败，降级到 ' + this._chunkSize + 'B 重试: ' + e.message);
          continue;
        }
        throw e;
      }
    }
    this._txBytes += payload.length;
    this._txFrames += 1;
    this.emit('tx', payload);
  }

  async _writeOnce(part, idx, chunks) {
    const value = part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength);
    const base = {
      deviceId: this._deviceId,
      serviceId: this._serviceId,
      characteristicId: this._writeCharId,
      value,
    };
    try {
      // 硬约束：必须 Write With Response
      await wxp(wx.writeBLECharacteristicValue, Object.assign({}, base, { writeType: 'write' }));
    } catch (e) {
      // 个别 ROM 对 writeType 兼容差：降级一次（默认行为多数平台仍为带响应写）
      this._log('[write] writeType=write 失败(分片 ' + (idx + 1) + '/' + chunks + ')，降级重试: ' + e.message);
      await wxp(wx.writeBLECharacteristicValue, base);
    }
  }

  // ── 断开 ──────────────────────────────────────────────────────────
  // opts.keepAdapter=true：只断开连接，保持适配器打开（切后台用）。
  // iOS 上 closeBluetoothAdapter 会让已发现的外设句柄失效，回前台再直连
  // 旧 deviceId 会一直等到系统超时，所以后台只关连接、不关适配器。
  async disconnect(opts) {
    const keepAdapter = !!(opts && opts.keepAdapter);
    this._wantDisconnect = true;
    this._gen++;
    clearTimeout(this._reconnectTimer);
    this._stopRxWatchdog();
    this._manualDeviceId = null;
    const id = this._deviceId;
    this._deviceId = null;
    if (id) {
      try { await withTimeout(wxp(wx.closeBLEConnection, { deviceId: id }), 1500); } catch (e) { /* 忽略 */ }
    }
    if (!keepAdapter) {
      try { await withTimeout(wxp(wx.closeBluetoothAdapter), 1500); } catch (e) { /* 忽略 */ }
      // 适配器已关闭，下次 openBluetoothAdapter 后需要重新注册全局监听
      this._globalHooksInstalled = false;
    }
    this._setState(STATE.IDLE, '已断开');
  }

  // 调试用：最近一帧十六进制
  static hexPreview(bytes, max) {
    const h = toHex(bytes);
    return h.length > max ? h.slice(0, max) + '…' : h;
  }
}

module.exports = { BleLink, STATE };
