// 主仪表页：BLE → TeslaClient（握手 + 加密轮询 + plain 回退）→ 车辆快照 → WXML 仪表
'use strict';

const config = require('../../config/index');
const { BleLink } = require('../../core/bleLink');
const { VehicleState } = require('../../core/vehicleState');
const { TeslaClient } = require('../../core/teslaClient');
const uiModel = require('../../core/uiModel');
const { TelemetryStore } = require('../../core/telemetryStore');
const { TelemetryRecorder } = require('../../core/telemetryRecorder');

const REDRAW_MS = 250;
const MAX_LOG = 40;
const DOUBLE_TAP_MS = 300;
const SPEED_TWEEN_STEP_MS = 50; // 速度插值刷新间隔
const SPEED_TWEEN_TAU_MS = 110; // 指数逼近时间常数：越小追得越快
const STORAGE_VIN = 'vin';
const STORAGE_VIN_LIST = 'vinList';
const STORAGE_LAST_VEHICLE = 'lastVehicle';

// 遥测状态徽标用的简短格式化
function fmtKmShort(v) {
  if (v === null || v === undefined || isNaN(v)) return '--';
  return v < 1 ? Math.round(v * 1000) + 'm' : Number(v).toFixed(1) + 'km';
}
function fmtDurShort(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'min';
  return Math.floor(m / 60) + 'h' + (m % 60) + 'm';
}

function loadPrivKeyHex() {
  try {
    const secret = require('../../config/secret.js');
    return secret.CLIENT_KEY_HEX || '';
  } catch (e) {
    return '';
  }
}

// 读取上次成功连接的车辆（deviceId 在 Android 为 MAC、iOS 为本机 UUID）
// 空 → 用户没连过，下次启动不会自动连，必须手动扫描选择
function readLastVehicle() {
  try {
    const raw = wx.getStorageSync(STORAGE_LAST_VEHICLE);
    if (!raw) return null;
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object' || !obj.deviceId) return null;
    return {
      vin: String(obj.vin || '').trim().toUpperCase(),
      deviceId: String(obj.deviceId),
      name: String(obj.name || ''),
      at: Number(obj.at) || 0,
    };
  } catch (e) {
    return null;
  }
}

// BLE 设备 → 列表项。优先展示 WeChat 的 name（车机自定义名更友好），
// 没有 name 时退回广播名 localName；两者不同时把另一个放进 meta 方便核对。
function formatScanDevice(d) {
  const primary = d.name || d.localName || '';
  const secondary = d.name && d.localName && d.name !== d.localName ? d.localName : '';
  return {
    deviceId: d.deviceId,
    title: primary || '(未命名设备)',
    meta: [secondary, d.deviceId].filter(Boolean).join(' · '),
    rssiText: typeof d.RSSI === 'number' && d.RSSI > -127 ? d.RSSI + ' dBm' : '',
    name: d.name || '',
    localName: d.localName || '',
    suggested: !!d.suggested,
  };
}

function normalizeVin(v) {
  return String(v || '').trim().toUpperCase();
}

function isValidVin(v) {
  return /^[A-HJ-NPR-Z0-9]{11,17}$/.test(v);
}

// VIN 列表：维护用户保存过的车辆 VIN，连接前先选择要连哪台车。
// 存成字符串数组，去重并过滤非法值，避免脏数据带进界面。
function readVinList() {
  try {
    const raw = wx.getStorageSync(STORAGE_VIN_LIST);
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr)) return [];
    const out = [];
    arr.forEach((v) => {
      const vin = normalizeVin(v);
      if (isValidVin(vin) && out.indexOf(vin) < 0) out.push(vin);
    });
    return out;
  } catch (e) {
    return [];
  }
}

function writeVinList(list) {
  const out = [];
  (list || []).forEach((v) => {
    const vin = normalizeVin(v);
    if (isValidVin(vin) && out.indexOf(vin) < 0) out.push(vin);
  });
  try {
    wx.setStorageSync(STORAGE_VIN_LIST, JSON.stringify(out));
  } catch (e) {
    // 存储失败不阻塞连接流程
  }
  return out;
}

// 按当前 VIN 重新标记「推荐」设备（用户改 VIN 后无需重新扫描）
function withScanSuggestions(devices, targets) {
  const list = (targets || []).map((n) => String(n || '').trim().toUpperCase());
  return (devices || []).map((d) => {
    const name = String(d.name || '').trim().toUpperCase();
    const localName = String(d.localName || '').trim().toUpperCase();
    const suggested = !!((name && list.indexOf(name) >= 0)
      || (localName && list.indexOf(localName) >= 0));
    return Object.assign({}, d, { suggested });
  });
}

// ── 当前位置 ──────────────────────────────────────────────────────
// 位置名称由车机 LocationState.location_name 直接下发，小程序只负责展示，
// 不再调用地图逆地址解析 API。
function fmtCoord(v) {
  return Number(v).toFixed(5);
}

Page({
  data: {
    vin: '',
    showDebug: false,
    clock: '18:00',
    stateText: 'idle',
    connecting: false,
    statsText: '',
    logs: [],
    // 仪表 UI 模型由 WXML 渲染
    model: null,
    // 配钥浮层：phase = sending|waiting|ok|failed
    pair: { active: false, phase: '', title: '', sub: '', countdown: 0, sends: 0, maxSends: 0 },
    // 设备选择浮层：扫描到的 BLE 设备列表，由用户手动选择要连接的车
    scan: { active: false, devices: [], hint: '' },
    // VIN 维护浮层：保存过的 VIN 列表，连接前先选择要连哪台车
    vinManage: { active: false, list: [], input: '', hint: '' },
    // 当前位置：state = ok|coord|idle，主文案=地址/坐标/等待中，副文案=坐标或说明
    location: { state: 'idle', text: '--', sub: '等待车机位置…' },
    // 遥测记录：当前正在记录的会话（行驶/充电/停车）
    recActive: false,
    recText: '记录',
  },

  onLoad() {
    // 切后台时 _pauseForBackground 会置 true，回前台 _resumeFromBackground 恢复
    this._paused = false;
    // 读上次连过的车 → 有 deviceId 则启动后自动重连，没有则让用户手动选择
    this._lastVehicle = readLastVehicle();
    // 连接前先选 VIN：页面内选择/维护的 VIN（storage）优先，
    // config 只作为首次运行的默认值，最后才回退到上次连接记录。
    const vin = normalizeVin(wx.getStorageSync(STORAGE_VIN)
      || config.CFG.VIN
      || (this._lastVehicle && this._lastVehicle.vin));
    this._vinList = readVinList();
    if (vin && this._vinList.indexOf(vin) < 0) {
      this._vinList = writeVinList([vin].concat(this._vinList));
    }
    this.setData({ vin, 'vinManage.list': this.buildVinItems(vin) });
    // 原生导航栏标题：显示上次连接的车辆/设备名称（没有则留空）
    this.updateNavTitle(this._lastVehicle && this._lastVehicle.name);
    this.updateClock();
    this._clockTimer = setInterval(() => this.updateClock(), 1000);

    // 数据层
    this._vstate = new VehicleState();

    // BLE 链路
    this._link = new BleLink();
    // BleLink 的 [state] 日志与下面的 state 回调重复，过滤掉其余全部转发
    this._link.on('log', (m) => {
      if (m.indexOf('[state] ') !== 0) this.pushLog(m);
    });
    this._link.on('state', (s) => {
      this._vstate.setLink(s.state, s.detail);
      const busy = s.state === 'scanning' || s.state === 'connecting' || s.state === 'reconnecting';
      this.setData({
        stateText: s.state + (s.detail ? ' · ' + s.detail : ''),
        connecting: busy,
      });
      if (s.state === 'ready') {
        if (this.data.scan.active) this.setData({ 'scan.active': false });
        // 连接成功后记住这台车，下次启动直接重连
        const readyVin = String(this.data.vin || '').trim().toUpperCase();
        if (this._link.deviceId && readyVin) {
          const name = this._pendingDeviceName || (this._lastVehicle && this._lastVehicle.name) || '';
          this.saveLastVehicle(readyVin, this._link.deviceId, name);
          this._pendingDeviceName = '';
        }
      }
      this.pushLog('→ ' + s.state + ' ' + s.detail);
    });

    // 协议客户端：握手 → 加密轮询（明文旁路自动回退）
    this._client = new TeslaClient({
      link: this._link,
      vstate: this._vstate,
      vin: vin,
      privKeyHex: loadPrivKeyHex(),
      onLog: (m) => this.pushLog(m),
      onEvent: (ev) => this.onClientEvent(ev),
    });
    this._client.start();

    // 遥测记录：把快照流识别为行车/充电/停车会话并本地落库。
    // 切后台会暂停（BLE 断开），回前台恢复；记录页从 TelemetryStore 读取历史。
    this._telemetryStore = new TelemetryStore();
    this._telemetry = new TelemetryRecorder({
      vin: vin,
      getVin: () => normalizeVin(this.data.vin),
      store: this._telemetryStore,
      onSession: (s) => this.pushLog('遥测已保存: ' + (s.type === 'trip' ? '行车'
        : (s.type === 'charge' ? '充电' : '停车')) + ' ' + (s.id || '')),
      onActive: (info) => this.updateTelemetryBadge(info),
    });
    this._telemetry.start(() => this._vstate.get());

    // 快照变化用于更新调试计数；仪表模型由定时器刷新以处理数据过期
    this._vstate.subscribe(() => {
      const st = this._link.stats;
      this.setData({ statsText: 'rx ' + st.rxBytes + 'B/' + st.rxFrames + '帧' });
      // 车机位置变化 → 直接更新 UI（位置名称由车机下发，不调地图 API）
      this.refreshLocationFromVState();
    });

    // 缓存过上次车机就自动重连，省去每次手动扫描选择
    if (this._lastVehicle && this._lastVehicle.deviceId) {
      setTimeout(() => this.autoConnectLast(), 300);
    }

    // 注册到 App 层，小程序切后台（App.onHide）时自动清理 BLE + 定位，
    // 避免手机后台持续耗电。onUnload 时会先注销再自己清理，不会重复。
    this._registerAppCleanup();
  },

  onReady() {
    this.render();
    this._startTimers();
  },

  onShow() {
    // 从后台/其他应用回来：恢复定时器、轮询和 BLE 重连
    this._resumeFromBackground();
    this.refreshLocationFromVState();
  },

  // 页面被覆盖（如扫描弹窗）时什么都不用停：位置由 VState 驱动
  onHide() {
  },

  // 页面卸载：先注销 App 层的 cleanup，防止重复调用，再执行清理
  onUnload() {
    this._unregisterAppCleanup();
    this._fullCleanup();
  },

  // ── 清理注册（防止小程序切后台 / 页面卸载时 BLE 和定位一直耗电）──────
  _registerAppCleanup() {
    try {
      const app = getApp();
      const g = app.globalData;
      const cleanups = g._appCleanups = g._appCleanups || [];
      const resumes = g._appResumes = g._appResumes || [];
      const pauseFn = () => this._pauseForBackground();
      const resumeFn = () => this._resumeFromBackground();
      cleanups.push(pauseFn);
      resumes.push(resumeFn);
      this._appCleanupFn = pauseFn;
      this._appResumeFn = resumeFn;
    } catch (e) { /* App 未就绪时忽略 */ }
  },

  _unregisterAppCleanup() {
    try {
      const g = getApp().globalData;
      const cleanups = g._appCleanups;
      if (cleanups && this._appCleanupFn) {
        const i = cleanups.indexOf(this._appCleanupFn);
        if (i >= 0) cleanups.splice(i, 1);
      }
      const resumes = g._appResumes;
      if (resumes && this._appResumeFn) {
        const j = resumes.indexOf(this._appResumeFn);
        if (j >= 0) resumes.splice(j, 1);
      }
    } catch (e) { /* 忽略 */ }
    this._appCleanupFn = null;
    this._appResumeFn = null;
  },

  // 正在记录的会话 → 顶栏徽标（行车里程 / 充电功率 / 停车时长）
  updateTelemetryBadge(info) {
    let text = '记录';
    if (info && info.type === 'trip') text = '行车 ' + fmtKmShort(info.distanceKm);
    else if (info && info.type === 'charge') {
      text = info.powerKw > 0 ? '充电 ' + Number(info.powerKw).toFixed(1) + 'kW' : '充电';
    } else if (info && info.type === 'park') text = '停车 ' + fmtDurShort(info.durationMs);
    const active = !!info;
    if (text !== this.data.recText || active !== this.data.recActive) {
      this.setData({ recActive: active, recText: text });
    }
  },

  // 打开遥测记录页（行车 / 充电 / 停车历史）
  tapRecords() {
    wx.navigateTo({ url: '/pages/records/records' });
  },

  _startTimers() {
    clearInterval(this._redrawTimer);
    clearInterval(this._clockTimer);
    this.updateClock();
    this._clockTimer = setInterval(() => this.updateClock(), 1000);
    this._redrawTimer = setInterval(() => this.render(), REDRAW_MS);
  },

  _clearTimers() {
    clearInterval(this._redrawTimer);
    clearInterval(this._clockTimer);
    this._stopSpeedTween();
    clearTimeout(this._resumeConnectTimer);
    clearTimeout(this._pairHideTimer);
    this._redrawTimer = null;
    this._clockTimer = null;
    this._resumeConnectTimer = null;
  },

  // 切后台：断开 BLE、停掉定时器省电，但保留 BleLink/TeslaClient 实例，
  // 回前台时由 _resumeFromBackground 重新启动（旧实现直接永久销毁，导致回前台卡死）
  _pauseForBackground() {
    if (this._paused) return;
    this._paused = true;
    this._clearTimers();
    this._scanSeq = (this._scanSeq || 0) + 1;
    this._scanning = false;
    this._autoConnecting = false;
    this._pairDeadline = 0;
    // 关闭扫描/配钥浮层，避免回前台后全屏遮罩挡住所有点击
    const patch = {};
    if (this.data.scan.active) patch['scan.active'] = false;
    if (this.data.pair.active) patch['pair.active'] = false;
    if (this.data.vinManage.active) patch['vinManage.active'] = false;
    if (Object.keys(patch).length) this.setData(patch);
    if (this._link) this._link.stopScanNow();
    if (this._client) this._client.stop();
    // 后台不再收 BLE 数据：结束当前遥测会话（标记 background），回前台重新开始
    if (this._telemetry) this._telemetry.pause();
    // 只断开连接、保留适配器：iOS 上关适配器会让已发现的外设句柄失效，
    // 回前台直连旧 deviceId 会一直超时
    if (this._link) this._link.disconnect({ keepAdapter: true });
  },

  // 回前台：恢复定时器 + 轮询，并自动重连上次的车机
  _resumeFromBackground() {
    if (!this._paused) return;
    this._paused = false;
    this._startTimers();
    if (this._client) this._client.start();
    if (this._telemetry) this._telemetry.resume(() => this._vstate.get());
    this.render();
    this._scheduleResumeConnect();
    this.pushLog('回到前台，恢复仪表');
  },

  // 后台断开是异步的，等链路真正回到 idle 再发起重连，避免两条流程打架
  _scheduleResumeConnect() {
    clearTimeout(this._resumeConnectTimer);
    let tries = 0;
    const attempt = () => {
      this._resumeConnectTimer = null;
      if (this._paused) return;
      if (!this._lastVehicle || !this._lastVehicle.deviceId) return; // 没连过就等用户手动选择
      const state = this._link ? this._link.state : 'idle';
      if (state === 'ready' || state === 'connecting' || state === 'scanning' || state === 'reconnecting') return;
      if (state !== 'idle') {
        if (tries++ < 20) this._resumeConnectTimer = setTimeout(attempt, 300);
        return;
      }
      this.autoConnectLast();
    };
    this._resumeConnectTimer = setTimeout(attempt, 300);
  },

  // 页面卸载：先注销 App 层的回调，防止重复调用，再执行真正的销毁
  _fullCleanup() {
    this._paused = true;
    this._clearTimers();
    this._scanSeq = (this._scanSeq || 0) + 1;
    this._scanning = false;
    this._autoConnecting = false;
    if (this._link) this._link.stopScanNow();
    if (this._client) this._client.stop();
    if (this._telemetry) this._telemetry.stop('unload');
    if (this._link) this._link.disconnect();
  },

  updateClock() {
    const now = new Date();
    const clock = ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
    if (clock !== this.data.clock) this.setData({ clock });
  },

  // 原生导航栏标题只支持纯文本：用车辆/设备名称填充最上面那条标题栏，
  // 没有名称时清空，保持在页面内不额外占位。
  updateNavTitle(name) {
    const title = String(name || '').trim();
    if (title === this._navTitle) return;
    this._navTitle = title;
    wx.setNavigationBarTitle({ title });
  },

  render() {
    const vs = this._vstate.get();
    const model = uiModel.build(vs);

    // 诊断日志（面板打开时每 2s 推到调试面板一次；关闭时连字符串都不拼）
    const now = Date.now();
    // if (this.data.showDebug && (!this._diagTimer || now - this._diagTimer > 2000)) {
    //   this._diagTimer = now;
    //   const driveFresh = model.ready && vs.fresh.drive;
    //   this.pushLog('[speed-diag] ready=' + model.ready
    //     + ' link=' + vs.link.state
    //     + ' fresh.drive=' + vs.fresh.drive
    //     + ' driveFresh=' + driveFresh
    //     + ' snap.speed=' + vs.snap.speedKmh
    //     + ' model.speedVal=' + model.drive.speedVal
    //     + ' model.speedText=' + model.drive.speedText
    //     + ' powerKw=' + vs.snap.motorPowerKw
    //     + ' t_drive_ts=' + (this._vstate._ts ? this._vstate._ts['drive'] : '?'));
    // }

    // 速度平滑过渡
    this._syncSpeed(model);

    const json = JSON.stringify(model);
    if (json !== this._lastModelJson) {
      this._lastModelJson = json;
      this.setData({ model });
    }
    this.updatePairCountdown();
  },

  // ── 速度平滑 ──────────────────────────────────────────────────────
  // 车端数据约 300ms 才刷新一次，直接把整数写进界面会「一跳一跳」。
  // 这里维护一个浮点显示值，用指数逼近持续靠近目标（50ms 一帧），
  // 数字和速度弧都渲染插值后的值，看起来就是连续的加减速。
  _syncSpeed(model) {
    if (!model || !model.drive) return;
    const target = model.drive.speedVal;

    // 无有效速度 → 停动画并显示占位
    if (target === null || target === undefined) {
      this._speedDisp = null;
      this._speedTarget = null;
      this._stopSpeedTween();
      model.drive.speedText = '--';
      model.drive.speedNextText = '';
      model.drive.speedMainClass = 'speed-at-rest';
      model.drive.speedComingClass = 'speed-at-rest';
      return;
    }

    this._speedTarget = target;
    // 首次拿到速度：直接对齐，避免从 0 开始的无意义冲刺
    if (this._speedDisp === null || this._speedDisp === undefined) this._speedDisp = target;
    this._applySpeedDisplay(model);

    if (Math.abs(this._speedTarget - this._speedDisp) > 0.3) {
      this._startSpeedTween();
    } else {
      this._speedDisp = this._speedTarget;
      this._applySpeedDisplay(model);
      this._stopSpeedTween();
    }
  },

  // 把插值后的速度写进页面模型（数字 + 速度弧）
  _applySpeedDisplay(model) {
    model.drive.speedText = String(Math.round(this._speedDisp));
    model.drive.speedNextText = '';
    model.drive.speedMainClass = 'speed-at-rest';
    model.drive.speedComingClass = 'speed-at-rest';
    model.drive.speedVal = this._speedDisp;
    model.drive.speedArcStyle = uiModel.buildSpeedArcStyle(this._speedDisp);
  },

  _startSpeedTween() {
    if (this._speedTweenTimer) return;
    this._speedTweenLast = Date.now();
    this._speedTweenTimer = setInterval(() => this._speedTick(), SPEED_TWEEN_STEP_MS);
  },

  _stopSpeedTween() {
    if (this._speedTweenTimer) clearInterval(this._speedTweenTimer);
    this._speedTweenTimer = null;
  },

  // 指数逼近：disp += (target - disp) * (1 - e^(-dt/tau))
  // 用真实 dt 计算，定时器被系统节流时也不会算错。
  _speedTick() {
    const target = this._speedTarget;
    if (target === null || target === undefined
      || this._speedDisp === null || this._speedDisp === undefined) {
      this._stopSpeedTween();
      return;
    }
    const now = Date.now();
    const dt = Math.max(1, now - (this._speedTweenLast || now));
    this._speedTweenLast = now;
    const k = 1 - Math.exp(-dt / SPEED_TWEEN_TAU_MS);
    let disp = this._speedDisp + (target - this._speedDisp) * k;
    if (Math.abs(target - disp) < 0.3) disp = target;

    const prevInt = Math.round(this._speedDisp);
    this._speedDisp = disp;
    // 只更新速度相关字段，避免每 50ms 重渲染整个仪表
    if (this.data.model && this.data.model.drive) {
      const patch = {
        'model.drive.speedVal': disp,
        'model.drive.speedArcStyle': uiModel.buildSpeedArcStyle(disp),
      };
      const curInt = Math.round(disp);
      if (curInt !== prevInt) patch['model.drive.speedText'] = String(curInt);
      this.setData(patch);
    }
    if (disp === target) this._stopSpeedTween();
  },

  // ── 配钥浮层 ──────────────────────────────────────────────────────
  setPair(patch) {
    this.setData({ pair: Object.assign({}, this.data.pair, patch) });
  },

  updatePairCountdown() {
    if (!this.data.pair.active || this.data.pair.phase !== 'waiting' || !this._pairDeadline) return;
    const left = Math.max(0, Math.ceil((this._pairDeadline - Date.now()) / 1000));
    if (left !== this.data.pair.countdown) this.setData({ 'pair.countdown': left });
    // 贴卡倒计时结束但车端仍在处理：继续等终态/握手，避免界面看起来卡住
    if (left === 0 && this.data.pair.sub !== '倒计时结束，仍在等待车端确认…') {
      this.setData({ 'pair.sub': '倒计时结束，仍在等待车端确认…' });
    }
  },

  // ── 客户端事件 ────────────────────────────────────────────────────
  onClientEvent(ev) {
    switch (ev.type) {
      case 'session':
        if (ev.ok) {
          this._pairDeadline = 0;
          if (this.data.pair.active && this.data.pair.phase === 'ok') {
            // 保持「配钥成功」提示，避免会话就绪事件立刻把浮层关掉
            this.setPair({ sub: '配钥完成，加密会话已建立' });
            clearTimeout(this._pairHideTimer);
            this._pairHideTimer = setTimeout(() => {
              if (this.data.pair.phase === 'ok') this.setPair({ active: false });
            }, 2500);
          } else {
            this.setPair({ active: false });
          }
          this.setData({ stateText: 'ready · 加密会话' });
        } else this.pushLog('会话失败: ' + (ev.reason || ''), true);
        break;
      case 'notPaired':
        this._pairDeadline = 0;
        this.setPair({ active: true, phase: 'sending', title: '钥匙未配对',
          sub: '正在向车端发送配钥请求…', sends: 0, countdown: 0 });
        this.pushLog('本机公钥未配对，进入配钥流程');
        this.setData({ stateText: 'ready · 未配对' });
        break;
      case 'pairing':
        this.onPairingEvent(ev);
        break;
      case 'plainFallback':
        this.setData({ stateText: 'ready · 直连模式' });
        break;
      case 'fault':
        // fault 已由客户端日志记录
        break;
      case 'error':
        if (ev.message === 'NO_KEY') this.pushLog('缺少私钥：请复制 config/secret.example.js 为 config/secret.js', true);
        break;
      default:
        break;
    }
  },

  onPairingEvent(ev) {
    switch (ev.phase) {
      case 'sending': {
        // 真车不一定回 OPERATIONSTATUS_WAIT（多数车型只在中控弹确认框），
        // 所以请求发出后就切到「贴卡倒计时」，不能一直停在发送态等回包。
        if (ev.sends <= 1) {
          const waitMs = ev.waitMs || config.CFG.PAIR_TAP_WINDOW_MS || 30000;
          this._pairDeadline = Date.now() + waitMs;
          this.setPair({
            phase: 'waiting', title: '请轻点钥匙卡',
            sub: '把钥匙卡贴到中控台读卡器，再按屏幕提示确认',
            sends: ev.sends, maxSends: ev.maxSends,
            countdown: Math.ceil(waitMs / 1000),
          });
        } else {
          this.setPair({ sends: ev.sends, maxSends: ev.maxSends });
        }
        break;
      }
      case 'waiting':
        // 车端已受理，等待贴卡确认（倒计时由 render 驱动）
        this._pairDeadline = Date.now() + (ev.waitMs || 0);
        this.setPair({ phase: 'waiting', title: '请轻点钥匙卡',
          sub: '在车端中控感应区轻点钥匙卡确认配钥', countdown: Math.ceil((ev.waitMs || 0) / 1000) });
        break;
      case 'ok':
        this._pairDeadline = 0;
        this.setPair({ phase: 'ok', title: '配钥成功', sub: '正在重新建立加密会话…' });
        clearTimeout(this._pairHideTimer);
        this._pairHideTimer = setTimeout(() => {
          if (this.data.pair.phase === 'ok') this.setPair({ active: false });
        }, 2500);
        break;
      case 'verifying':
        // 车端已回终态成功，等加密握手确认后再切「配钥成功」
        this._pairDeadline = 0;
        this.setPair({ phase: 'verifying', title: '正在确认钥匙',
          sub: ev.reason || '车端已受理，正在确认钥匙是否生效…', countdown: 0 });
        break;
      case 'failed':
        this._pairDeadline = 0;
        this.setPair({ phase: 'failed', title: '配钥未完成',
          sub: ev.reason || ('被车端拒绝（info=' + ev.info + '），稍后自动重试') });
        // 对齐 PairingHint：失败提示短时展示后自动收起，恢复仪表
        clearTimeout(this._pairHideTimer);
        this._pairHideTimer = setTimeout(() => {
          if (this.data.pair.phase === 'failed') this.setPair({ active: false });
        }, 8000);
        break;
      case 'roundRestart':
        this._pairDeadline = 0;
        if (ev.waitMs) {
          this._pairDeadline = Date.now() + ev.waitMs;
          this.setPair({ phase: 'waiting', title: '重新发起配钥',
            sub: '请把钥匙卡贴到中控台读卡器', countdown: Math.ceil(ev.waitMs / 1000) });
        } else {
          this.setPair({ phase: 'sending', title: '钥匙未配对',
            sub: '重新向车端发送配钥请求…', countdown: 0 });
        }
        break;
      default:
        break;
    }
  },

  // ── 当前位置（车机 LocationState 直接下发） ───────────────────────
  setLoc(patch) {
    this.setData({ location: Object.assign({}, this.data.location, patch) });
  },

  // 从 VState 读取车机坐标和位置名称 → 更新 UI。
  // location_name 由车机自带（LocationState 字段 113），无需调用地图逆地址 API。
  // VehicleState 快照变化（包括 location 分组）时由 subscribe 回调自动调用。
  refreshLocationFromVState() {
    // 等页面 data 初始化完成再渲染（onLoad 里 VState 可能先通知，但 data.location 还没 ready）
    if (!this.data || !this.data.location) return;

    const vs = this._vstate.get();
    const name = typeof vs.snap.locationName === 'string' ? vs.snap.locationName.trim() : '';
    const lat = vs.snap.latitude;
    const lng = vs.snap.longitude;
    const ready = vs.link.ready;
    const fresh = ready && vs.fresh.location;

    // 车机未连上 → 显示等待
    if (!ready) {
      this.updateLoc({ state: 'idle', text: '--', sub: '等待连接车机…' });
      return;
    }

    const hasCoord = lat !== null && lng !== null && isFinite(lat) && isFinite(lng);
    // 连上了但车端还没回 location_state → 继续等
    if (!hasCoord && !name) {
      this.updateLoc({ state: 'idle', text: '--', sub: '等待车机位置数据…' });
      return;
    }

    const coords = hasCoord ? fmtCoord(lat) + ', ' + fmtCoord(lng) : '';
    // 主文案优先用车机下发的地址名称，没有名称时退回坐标
    const text = name || coords;
    let sub = '';
    if (fresh) sub = coords;
    else if (coords) sub = coords + '（位置数据过期）';
    else sub = '位置数据过期';

    // 只有「有名称且数据新鲜」才算实时位置（绿点）；过期时退回坐标态
    this.updateLoc({ state: (name && fresh) ? 'ok' : 'coord', text: text || '--', sub });
  },

  // 只在内容变化时 setData，避免 drive 300ms 快照触发无意义的渲染
  updateLoc(next) {
    const cur = this.data.location;
    if (cur.state === next.state && cur.text === next.text && cur.sub === next.sub) return;
    this.setLoc(next);
  },

  // 点击定位块：弹出车机原始坐标；没有坐标时按是否有位置名称给出提示
  tapLocation() {
    const vs = this._vstate.get();
    const lat = vs.snap.latitude;
    const lng = vs.snap.longitude;
    if (lat === null || lng === null || !isFinite(lat) || !isFinite(lng)) {
      // 有名称但不带坐标时（部分车型），保留界面上的名称，只提示坐标不可用
      const name = typeof vs.snap.locationName === 'string' ? vs.snap.locationName.trim() : '';
      if (name) {
        wx.showToast({ title: '车机未提供坐标', icon: 'none' });
      } else {
        this.updateLoc({ state: 'idle', text: '--', sub: '请先连接车机以获取位置' });
      }
      return;
    }
    wx.showToast({ title: fmtCoord(lat) + ', ' + fmtCoord(lng), icon: 'none' });
  },

  // ── 连接控制 ──────────────────────────────────────────────────────
  // 顶栏「连接/断开」按钮：已连接则断开；否则先选 VIN，再扫描连接
  tapConnection() {
    const model = this.data.model;
    if (model && model.ready) {
      this.tapDisconnect();
      return;
    }
    // 连接前先选择 VIN：确定要连哪台车，再扫描对应广播名
    if (this._autoConnecting) {
      this._autoConnecting = false;
      this._link.disconnect().catch(() => {});
    }
    this.openVinManage();
  },

  // ── VIN 维护 ──────────────────────────────────────────────────────
  buildVinItems(current) {
    const cur = normalizeVin(current);
    return (this._vinList || []).map((vin) => ({
      vin: vin,
      active: vin === cur,
      meta: vin === cur ? '当前使用' : '轻触选择并扫描连接',
    }));
  },

  // 切换当前 VIN：同步客户端、storage 与列表；换车时清掉旧车的自动重连记录
  applyVin(vin) {
    const next = normalizeVin(vin);
    const prev = normalizeVin(this.data.vin);
    this.setData({ vin: next });
    if (this._client) this._client.setVin(next);
    try {
      if (next) wx.setStorageSync(STORAGE_VIN, next);
      else wx.removeStorageSync(STORAGE_VIN);
    } catch (e) {
      // 存储失败不阻塞连接
    }
    if (prev && prev !== next && this._lastVehicle) {
      this._lastVehicle = null;
      this.updateNavTitle('');
      try { wx.removeStorageSync(STORAGE_LAST_VEHICLE); } catch (e) { /* 忽略 */ }
    }
    if (next) this._vinList = writeVinList((this._vinList || []).concat(next));
  },

  openVinManage() {
    const current = normalizeVin(this.data.vin || this.resolveVin());
    this.setData({
      vinManage: {
        active: true,
        list: this.buildVinItems(current),
        input: '',
        hint: (this._vinList && this._vinList.length)
          ? '轻触 VIN 即可扫描并连接该车辆'
          : '还没有保存的 VIN，请在下方输入后添加',
      },
    });
  },

  closeVinManage() {
    this.setData({ 'vinManage.active': false });
  },

  onVinInput(e) {
    this.setData({ 'vinManage.input': e.detail.value || '' });
  },

  tapAddVin() {
    const vin = normalizeVin(this.data.vinManage.input);
    if (!isValidVin(vin)) {
      this.setData({ 'vinManage.hint': 'VIN 格式不正确（11–17 位，不含 I/O/Q）' });
      return;
    }
    const busy = this._link && this._link.state !== 'idle';
    if (busy) {
      // 已连接/连接中只保存，不切换当前 VIN，避免和旧车链路混用
      this._vinList = writeVinList((this._vinList || []).concat(vin));
      this.setData({
        'vinManage.input': '',
        'vinManage.list': this.buildVinItems(this.data.vin),
        'vinManage.hint': '已保存 VIN，轻触该行即可断开当前车辆并连接',
      });
    } else {
      this.applyVin(vin);
      this.setData({
        'vinManage.input': '',
        'vinManage.list': this.buildVinItems(vin),
        'vinManage.hint': '已保存 VIN，轻触该行即可扫描连接',
      });
    }
    this.pushLog('已保存 VIN：' + vin);
  },

  tapDeleteVin(e) {
    const vin = normalizeVin(e.currentTarget.dataset.vin);
    if (!vin) return;
    this._vinList = writeVinList((this._vinList || []).filter((v) => v !== vin));
    let current = normalizeVin(this.data.vin);
    if (current === vin) {
      current = this._vinList[0] || '';
      this.applyVin(current);
    }
    this.setData({
      'vinManage.list': this.buildVinItems(current),
      'vinManage.hint': this._vinList.length
        ? '已删除 ' + vin
        : '列表已空，请输入 VIN 后添加',
    });
  },

  // 选中 VIN 后关闭浮层并扫描；若正在连接/已连接，先断开再扫描
  tapSelectVin(e) {
    const vin = normalizeVin(e.currentTarget.dataset.vin);
    if (!isValidVin(vin)) return;
    // 终止可能仍在进行的扫描/自动重连，避免旧回调把扫描浮层又弹出来
    this._scanSeq = (this._scanSeq || 0) + 1;
    this._scanning = false;
    this._autoConnecting = false;
    if (this._link) this._link.stopScanNow();
    this.applyVin(vin);
    this.setData({ 'vinManage.active': false });
    const scan = () => this.startScan();
    if (this._link && this._link.state !== 'idle') {
      this._link.disconnect().then(scan, scan);
    } else {
      scan();
    }
  },

  // 当前应使用的 VIN：页面内选择/维护的 VIN 优先（storage），config 仅作默认值，
  // 其次上次连过的车。每次打开或刷新扫描列表都会重新读取。
  resolveVin() {
    return normalizeVin(wx.getStorageSync(STORAGE_VIN)
      || this.data.vin
      || config.CFG.VIN
      || (this._lastVehicle && this._lastVehicle.vin));
  },

  normalizedVin() {
    const vin = normalizeVin(this.data.vin);
    if (vin !== this.data.vin) this.setData({ vin });
    if (!isValidVin(vin)) {
      this.pushLog('VIN 格式不合法：' + vin, true);
      return '';
    }
    return vin;
  },

  // 记住上次成功连接的车辆，下次启动直接连接，不再扫描选择
  saveLastVehicle(vin, deviceId, name) {
    const rec = { vin: vin, deviceId: deviceId, name: name || '', at: Date.now() };
    try {
      wx.setStorageSync(STORAGE_VIN, vin);
      wx.setStorageSync(STORAGE_LAST_VEHICLE, JSON.stringify(rec));
      this._lastVehicle = rec;
      this._vinList = writeVinList([vin].concat(this._vinList || []));
      this.updateNavTitle(name);
      if (this.data.vinManage.active) {
        this.setData({ 'vinManage.list': this.buildVinItems(vin) });
      }
    } catch (e) {
      this.pushLog('保存上次车机失败: ' + e.message, true);
    }
  },

  // 启动/回前台自动重连上次车机：第一次按 deviceId 直连（快），之后每次
  // 都重新扫描发现设备再连，并退避重试。iOS 上旧 deviceId 在适配器重启
  // 或连接残留时可能失效，必须重新发现；连续失败则交给用户手动选择。
  autoConnectLast() {
    const saved = this._lastVehicle;
    const vin = this.normalizedVin();
    if (!saved || !saved.deviceId || !vin) return;
    // VIN 已切换：旧车的 deviceId 不再适用，交给用户重新选择并扫描
    if (saved.vin && saved.vin !== vin) return;
    if (this._link.state !== 'idle') return;
    if (this._scanning || this.data.scan.active) return; // 用户已经手动开始扫描时不抢占
    this.pushLog('自动连接上次车机：' + (saved.name || saved.deviceId));
    this._autoConnecting = true;
    const MAX_ATTEMPTS = 3;

    const attempt = (n) => {
      if (!this._autoConnecting) return;
      // 直连只试第一次；失败后必须重新扫描，拿本次会话真正发现的设备再连
      const task = n === 1 ? this._link.connectDevice(saved.deviceId, vin) : this._link.connect(vin);
      task.then(() => {
        this._autoConnecting = false;
      }).catch((e) => {
        if (!this._autoConnecting) return; // 用户已手动接管，不再继续自动流程
        this.pushLog('第 ' + n + ' 次自动连接失败（' + e.message + '）', true);
        if (n >= MAX_ATTEMPTS) {
          this._autoConnecting = false;
          this.pushLog('自动连接失败：请确认车机/模拟器仍在广播，或点击「连接」选择车辆', true);
          return;
        }
        // 退避重试：给 BLE 栈时间释放上一次失败的连接
        setTimeout(() => {
          if (!this._autoConnecting) return;
          const state = this._link.state;
          if (state === 'ready' || state === 'connecting' || state === 'scanning' || state === 'reconnecting') return;
          attempt(n + 1);
        }, 1500 * n);
      });
    };
    attempt(1);
  },

  // 扫描所有 BLE 设备并列出，由用户手动选择要连接的车。
  // 每次打开/刷新都会重新读取 VIN，改完 config 后直接刷新列表即可生效。
  startScan() {
    const vin = this.resolveVin();
    if (vin && vin !== this.data.vin) {
      this.setData({ vin });
      if (this._client) this._client.setVin(vin);
      this.pushLog('VIN 已刷新：' + vin);
    }
    const targets = vin ? this._link.targetNamesFor(vin) : [];
    const seq = (this._scanSeq || 0) + 1;
    this._scanSeq = seq;
    this._scanning = true;
    this.setData({
      scan: {
        active: true, devices: [],
        hint: isValidVin(vin)
          ? '正在扫描附近的 BLE 设备…'
          : '未配置车辆 VIN，请点击顶部 VIN 添加后再连接',
      },
    });
    this._link.scanDevices(vin, 10000, (list) => {
      if (this._scanSeq !== seq) return;
      this.setData({
        'scan.devices': withScanSuggestions(list.map(formatScanDevice), targets),
        'scan.hint': '扫描中… 已发现 ' + list.length + ' 个特斯拉设备',
      });
    }).then((list) => {
      if (this._scanSeq !== seq) return;
      this._scanning = false;
      const devices = withScanSuggestions(list.map(formatScanDevice), targets);
      let hint;
      if (!isValidVin(vin)) {
        hint = '未配置车辆 VIN，请点击顶部 VIN 添加后再连接';
      } else if (!devices.length) {
        hint = '没有扫描到特斯拉 BLE 设备。请确认手机蓝牙已开启、定位权限已允许，车辆在附近并已唤醒。';
      } else if (devices.some((d) => d.suggested)) {
        hint = '已找到匹配的设备，轻触即可连接。';
      } else {
        hint = '未发现与当前 VIN 匹配的设备。列表中只显示附近的其他特斯拉，轻触你的车即可连接。';
      }
      this.setData({ scan: { active: true, devices, hint } });
    }).catch((e) => {
      if (this._scanSeq !== seq) return;
      this._scanning = false;
      this.setData({ 'scan.hint': '扫描失败：' + e.message });
      this.pushLog('扫描失败: ' + e.message, true);
    });
  },

  tapRescan() {
    this._scanSeq = (this._scanSeq || 0) + 1;
    this._link.stopScanNow();
    this.setData({ 'scan.hint': '正在重新扫描…' });
    setTimeout(() => {
      if (this.data.scan.active) this.startScan();
    }, 300);
  },

  tapCancelScan() {
    this._scanSeq = (this._scanSeq || 0) + 1;
    this._scanning = false;
    this._link.stopScanNow();
    this.setData({ 'scan.active': false });
  },

  tapPickDevice(e) {
    const deviceId = e.currentTarget.dataset.id;
    // 以打开/刷新扫描列表时解析出的 VIN 为准
    const vin = this.normalizedVin();
    if (!deviceId || !vin) return;
    const dev = (this.data.scan.devices || []).find((d) => d.deviceId === deviceId);
    this._scanSeq = (this._scanSeq || 0) + 1;
    this._scanning = false;
    this._link.stopScanNow();
    this.setData({ 'scan.active': false });
    if (this._client) this._client.setVin(vin);
    this._pendingDeviceName = dev ? dev.title : '';
    if (dev && dev.title && !dev.suggested) {
      this.pushLog('提示：设备广播名与 VIN 推导名不一致，若握手失败请先核对 VIN');
    }
    this.pushLog('手动连接：' + (dev ? dev.title : deviceId) + '（VIN ' + vin + '）');
    this._link.connectDevice(deviceId, vin)
      .catch((err) => {
        this._pendingDeviceName = '';
        this.pushLog('连接失败: ' + err.message, true);
      });
  },

  tapDisconnect() {
    this._link.disconnect().catch((e) => this.pushLog('断开失败: ' + e.message, true));
  },

  toggleDebug() {
    this.setData({ showDebug: !this.data.showDebug });
  },

  // 复制当前日志面板内容，便于反馈问题
  copyLogs() {
    const text = (this._logs || []).join('\n');
    if (!text) {
      wx.showToast({ title: '暂无日志', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '已复制', icon: 'none' }),
    });
  },

  // 发布版隐藏日志入口：双击小汽车切换日志面板
  tapCar() {
    const now = Date.now();
    if (now - (this._lastCarTap || 0) <= DOUBLE_TAP_MS) {
      this._lastCarTap = 0;
      this.toggleDebug();
    } else {
      this._lastCarTap = now;
    }
  },

  // 日志始终输出到控制台（面板关闭也能看到出错原因）；面板打开时同时显示在界面上。
  // isError=true 用 console.error 输出，便于在控制台快速筛出报错。
  pushLog(line, isError) {
    const now = new Date();
    const ts = ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2) + ':' + ('0' + now.getSeconds()).slice(-2);
    const text = ts + ' ' + line;
    if (isError) console.error('[tesla] ' + text);
    else console.log('[tesla] ' + text);
    if (!this.data.showDebug) return;
    this._logs = this._logs || [];
    this._logs.push(text);
    if (this._logs.length > MAX_LOG) this._logs.splice(0, this._logs.length - MAX_LOG);
    this.setData({ logs: this._logs.slice() });
  },

  // 调试用：客户端公钥
  clientPubHex() {
    return this._client ? this._client.pubHex() : '';
  },
});
