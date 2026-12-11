// TeslaClient：加密握手状态机 + 串行化数据轮询 + fault 处理 + 明文配钥
// 移植自 ESP32 TeslaClient.cpp / TeslaCrypto.cpp，接入 BleLink 与 VehicleState
//
// 链路契约（硬约束）：
// - 握手成功前丢弃所有非握手帧（53B 旁路帧按噪声处理，计满即自动回退 plain 模式）
// - 命令串行化：同一时刻只允许一条加密命令在途（pollPending）
// - 写特征一律带响应写（BleLink.send 内部保证）
'use strict';

const { CFG, SIM_PAYLOAD_LEN } = require('../config/index');
const { STATE } = require('./bleLink');
const { FrameParser, MODE_PLAIN, MODE_ENCRYPTED } = require('./frameParser');
const { VehicleState } = require('./vehicleState');
const { decodeSimPayload } = require('./teslaPayload');
const { parseCarServerResponse } = require('./carServer');
const sessionCrypto = require('./crypto/session');
const crypto = require('./crypto/index');
const pb = require('./pbCodec');
const { fromHex, toHex, bytesEqual } = require('../utils/bytes');

const MILES_TO_KM = 1.609344;
const TICK_MS = 50;

// UniversalMessage.MessageFault_E（universal_message.proto）
const FAULT_NONE = 0;
const FAULT_UNKNOWN_KEY_ID = 3;      // 本机公钥不在车端白名单（未配对）
const FAULT_INACTIVE_KEY = 4;
const FAULT_INVALID_SIGNATURE = 5;
const FAULT_INVALID_TOKEN_OR_COUNTER = 6;
const FAULT_INCORRECT_EPOCH = 15;
const FAULT_TIME_EXPIRED = 17;
const FAULT_RESPONSE_MTU_EXCEEDED = 25;
// 这些 fault 表示会话失步，需要重新握手
const DESYNC_FAULTS = [FAULT_INVALID_SIGNATURE, FAULT_INVALID_TOKEN_OR_COUNTER,
  FAULT_INCORRECT_EPOCH, FAULT_TIME_EXPIRED];

// VCSEC.OperationStatus_E
const OP_WAIT = 1;
const OP_OK = 0;
const OP_ERROR = 2;

const FAULT_NAMES = {
  1: 'BUSY', 2: 'TIMEOUT', 3: 'UNKNOWN_KEY_ID(未配对)', 4: 'INACTIVE_KEY',
  5: 'INVALID_SIGNATURE', 6: 'COUNTER_USED', 7: 'NO_PRIVILEGES', 8: 'INVALID_DOMAINS',
  9: 'INVALID_COMMAND', 10: 'DECODING', 15: 'INCORRECT_EPOCH', 17: 'TIME_EXPIRED',
  25: 'RESPONSE_MTU_EXCEEDED',
};

// VCSEC.WhitelistOperation_information_E（配钥失败原因，TeslaBleBackend 同款文案）
const PAIR_INFO_TEXT = {
  4: '白名单已满，请先在车机删除一把钥匙',
  5: '当前钥匙不是车主钥匙，无权添加',
  6: '公钥格式非法',
  13: '公钥已在白名单',
  14: '必须在中控台刷卡确认',
  24: '车主拒绝了配钥请求',
  25: '等待刷卡超时',
  26: '等待中控台确认超时',
};

function nowMs() { return Date.now(); }

function pairInfoText(info) {
  if (info === undefined || info === null) return '未知错误';
  return PAIR_INFO_TEXT[info] || ('未知错误 info=' + info);
}

class TeslaClient {
  // opts: { link, vstate, vin, privKeyHex, onLog, onEvent }
  constructor(opts) {
    this._link = opts.link;
    this._vstate = opts.vstate || new VehicleState();
    this._vin = opts.vin;
    this._onLog = opts.onLog || function () {};
    this._onEvent = opts.onEvent || function () {};

    // 客户端密钥
    const priv = fromHex(opts.privKeyHex || '');
    this._priv = priv.length === 32 ? priv : null;
    this._pub = this._priv ? crypto.derivePublicKey(this._priv) : null;

    this._session = new sessionCrypto.TeslaSession(this._vin);

    // 组帧器：加密模式起步（握手响应用 2B 长度前缀帧），握手成功前置 false
    this._parser = new FrameParser();
    this._parser.setMode(MODE_ENCRYPTED);
    this._parser.setHandshakeDone(false);
    this._plainMode = false; // 检测到纯旁路模拟器后回退 plain
    this._noiseCount = 0;
    this._parser.onDropped = () => { this._noiseCount++; };

    // 状态机
    this._hasSession = false;
    this._hsTries = 0;
    this._nextHsAt = 0;
    this._challenge = null;
    this._routing = null;

    this._pollPending = null; // { reqTag, counter, uuid, kind, sentAt }
    // 响应超时自适应：实测 RTT 的滑动平均 + 连续超时倍率
    this._pollRttEwma = 0;
    this._pollTimeoutBackoff = 1;
    this._nextDriveAt = 0;
    // 高频轮询：drive 必带，closures 搭车——车门/锁止状态因此从 30s 级刷新
    // 变成 300ms 级（开关门能立刻看到），代价是响应多 ~32B。
    this._driveKinds = ['drive', 'closures'];
    // 辅助数据批次：每 30s 抓一轮，拆成三组：
    // charge / tire / climate+location。
    // charge 与 tire 一起请求时车端响应会超过单帧上限并回 fault=25，必须分开；
    // climate+location 体积较小，可以共用一条请求。
    this._auxGroups = [['charge'], ['tire'], ['climate', 'location']];
    // 首次连接时逐项抓取（不组合），便于在日志里核对每个种类的帧长
    this._firstKinds = ['drive', 'closures', 'charge', 'tire', 'climate', 'location'];
    this._auxQueue = []; // [{ kinds:[...], label, notBefore }]
    this._nextAuxAt = 0;
    this._auxFirstBatch = true;
    this._auxFrameBytes = 0; // 本批辅助请求帧字节累计（调试：评估合并请求的体积）
    this._rxFrameLen = 0; // 最近一帧接收帧长（含 2B 前缀），调试用
    this._lastRxLogAt = 0; // drive 响应体积日志节流
    this._lastTxLogAt = 0; // drive 请求体积日志节流

    this._notPaired = false;
    this._pairSends = 0;
    this._pairStartedAt = 0; // 最后一次 add-key-request 发送时刻（等待窗口基准）
    this._nextPairAt = 0;
    this._pairWaitNfc = false;
    this._pairWaitLogged = false;
    // 配钥状态机（对齐 TeslaBleBackend TeslaClient::onPairingStatus）：
    // terminal 回包只处理一次；车端回成功后必须等加密握手成功才提示配钥成功。
    this._pairDone = false;
    this._pairAwaitSession = false;
    this._pairAwaitInfo = 0;
    this._pairTerminalHandled = false;
    this._pairTerminalOp = 0;
    this._pairTerminalInfo = 0;

    this.stats = { hsSent: 0, hsOk: 0, cmdsSent: 0, respOk: 0, respFail: 0,
      timeouts: 0, staleResp: 0, lastRttMs: 0, decodeFail: 0, dropped: 0, noise: 0 };
    this._lastFaultLogAt = 0;
    this._lastDropLogAt = 0;
    this._timer = null;
    this._started = false;
    this._hooked = false; // link 监听只注册一次，stop() 后仍可 start() 恢复
  }

  get hasSession() { return this._hasSession; }

  // 切换车辆 VIN：握手/加密的个人化字段都用 VIN，换车时必须同步更新。
  // 会清空当前会话并重新握手，调用方应先重连到新设备。
  setVin(vin) {
    const v = String(vin || '').trim().toUpperCase();
    if (!v || v === this._vin) return;
    this._vin = v;
    this._session = new sessionCrypto.TeslaSession(v);
    this._resetCryptoState();
    if (this._link.state === STATE.READY) this._nextHsAt = nowMs() + 300;
  }

  // ── 生命周期 ──────────────────────────────────────────────────────
  // start() 可重复调用：小程序切后台 stop() 后，回前台再 start() 恢复轮询。
  // link 监听只在首次注册，避免恢复后同一帧被处理多次。
  start() {
    if (!this._hooked) {
      this._hooked = true;
      this._link.on('state', (s) => this._onLinkState(s));
      this._link.on('bytes', (b) => this.onBytes(b));
      if (!this._priv) {
        this._log('私钥未配置（config/secret.js），加密握手不可用');
        this._emit({ type: 'error', message: 'NO_KEY' });
      }
    }
    if (this._timer) return;
    this._started = true;
    this._timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._started = false;
  }

  _onLinkState(s) {
    if (s.state === STATE.READY) {
      this._resetCryptoState();
      this._nextHsAt = nowMs() + 300;
    } else {
      // 连接建立前/断开/重连中：清会话与在途命令
      this._resetCryptoState();
    }
  }

  _resetCryptoState() {
    this._hasSession = false;
    this._session.reset();
    // 关键：清掉上一条连接残留的半帧，否则重连后的握手响应会接在旧字节后面，
    // 长度前缀错位后可能一直组不出合法帧，表现为握手请求无限重发。
    this._parser.reset();
    this._pollPending = null;
    this._pollRttEwma = 0;
    this._pollTimeoutBackoff = 1;
    this._parser.setHandshakeDone(false);
    this._challenge = null;
    this._routing = null;
    this._hsTries = 0;
    this._nextHsAt = 0;
    this._nextDriveAt = 0;
    this._auxQueue = [];
    this._nextAuxAt = 0;
    this._auxFirstBatch = true;
    this._auxFrameBytes = 0;
    this._notPaired = false;
    this._pairSends = 0;
    this._pairWaitNfc = false;
    this._pairWaitLogged = false;
    this._pairStartedAt = 0;
    this._nextPairAt = 0;
    this._pairDone = false;
    this._pairAwaitSession = false;
    this._pairAwaitInfo = 0;
    this._pairTerminalHandled = false;
    this._pairTerminalOp = 0;
    this._pairTerminalInfo = 0;
    // plain 回退只在同一次连接内判定，断线后重新走加密握手
    if (this._plainMode) {
      this._plainMode = false;
      this._noiseCount = 0;
      this._parser.setMode(MODE_ENCRYPTED);
    }
  }

  // ── 字节入口 ──────────────────────────────────────────────────────
  onBytes(bytes) {
    if (!bytes || bytes.length === 0) return;

    // 模拟器在会话建立前仍会按 20Hz 推「裸 53B SimPayload」（无长度前缀）。
    // 这类通知必须整条识别、不能喂给长度前缀解析器，否则会把紧随其后的
    // 握手响应字节流冲乱，表现为客户端无限重发握手、而车端每次都回握手成功。
    // 仅在 plain 模式或会话建立前拦截，避免误伤真车恰好 53B 的加密分片。
    if (bytes.length === SIM_PAYLOAD_LEN && !FrameParser.isSelfFramed(bytes)
      && (this._plainMode || !this._hasSession)) {
      if (this._plainMode) {
        const d = decodeSimPayload(bytes);
        if (d) this._vstate.applySimPayload(d);
      } else {
        // 握手成功前按噪声丢弃，计满后由 tick 回退 plain 模式
        this._noiseCount++;
      }
      return;
    }

    const frames = this._parser.feed(bytes);
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.type === 'sim') {
        const d = decodeSimPayload(f.data);
        if (d) this._vstate.applySimPayload(d);
      } else if (f.type === 'enc') {
        this._handleEncFrame(f.data);
      }
    }
  }

  // ── 主循环 ────────────────────────────────────────────────────────
  tick() {
    if (this._link.state !== STATE.READY) return;
    const now = nowMs();

    if (!this._hasSession) {
      // 纯旁路模拟器探测：握手连败 3 次 + 噪声帧 ≥3 → 回退 plain（M3 行为）
      // 配钥确认期间不能回退，否则会错过终态成功后的握手确认
      if (!this._plainMode && !this._notPaired && !this._pairAwaitSession
        && this._hsTries >= CFG.HANDSHAKE_MAX_RETRY
        && this._noiseCount >= 3) {
        this._plainMode = true;
        this._parser.setMode(MODE_PLAIN);
        this._log('未检测到加密端点，切换到直连模式');
        this._emit({ type: 'plainFallback' });
      }
      if (this._plainMode) return;

      // 配钥流程：add-key-request 8s×3，WAIT 后等待贴卡（PAIR_WAIT_TIMEOUT_MS）。
      // 对齐 TeslaBleBackend：配钥等待期间不发握手（SessionInfoRequest 可能
      // 打断车端 NFC 刷卡提示）；车端回终态成功后再握手确认钥匙已生效。
      if (this._notPaired && !this._pairDone && CFG.PAIR_ON_DENIED) {
        if (!this._priv) return;
        const timedOut = now - this._pairStartedAt > CFG.PAIR_WAIT_TIMEOUT_MS;
        if (this._pairWaitNfc) {
          // 车辆已回 WAIT：纯等待刷卡/中控确认，不重发、不握手
          if (!timedOut) return;
          // 车端提示可能已消失，清空计数后重新走一轮 add-key-request
          this._pairWaitNfc = false;
          this._pairWaitLogged = false;
          this._pairSends = 0;
          this._pairStartedAt = now;
          this._nextPairAt = now;
          this._log('等待刷卡超时，重新发起 add-key-request');
          this._emit({ type: 'pairing', phase: 'roundRestart' });
        }
        if (this._pairSends < CFG.PAIR_MAX_SENDS) {
          if (now >= this._nextPairAt) this._sendPairingRequest();
          return;
        }
        // 发满次数仍未收到 WAIT：先静默等待，超时后允许重新配钥
        if (timedOut) {
          this._pairSends = 0;
          this._pairWaitLogged = false;
          this._pairStartedAt = now;
          this._nextPairAt = now;
          this._log('未收到车端配钥响应，重新尝试');
          this._emit({ type: 'pairing', phase: 'roundRestart' });
        }
        return;
      }

      // 握手：2s 重试 ×3，之后 15s 慢速重试
      if (this._nextHsAt && now >= this._nextHsAt) this._sendHandshake();
      return;
    }

    // 加密轮询：在途超时 → 清理并按类别退避。
    // 阈值随实测 RTT 和连续超时自适应：链路慢时自动放宽，避免每条响应都晚于
    // 固定 1.5s 而永远被丢弃；链路恢复后 EWMA 会慢慢收敛回基准值。
    if (this._pollPending && now - this._pollPending.sentAt > this._effectivePollTimeoutMs()) {
      const pending = this._pollPending;
      this._pollPending = null;
      this.stats.timeouts++;
      this._bumpPollTimeout();
      this._scheduleNextPoll(pending, CFG.POLL_RETRY_MS);
      this._logThrottled('轮询响应超时（' + (pending.kind || '-') + '，' + this.stats.timeouts
        + ' 次，下次阈值 ' + Math.round(this._effectivePollTimeoutMs()) + 'ms）', 3000);
    }
    if (!this._pollPending) {
      // 辅助批次到点：一次性入队所有辅助组
      if (this._auxQueue.length === 0 && this._nextAuxAt && now >= this._nextAuxAt) {
        this._startAuxBatch(now);
      }
      // 优先连续排空辅助批次（组之间不等待 30s），排空后恢复 Drive 高频轮询
      const aux = this._takeAuxJob(now);
      if (aux) {
        this._sendPoll(aux.kinds);
      } else if (now >= this._nextDriveAt) {
        this._sendPoll(this._driveKinds);
      }
    }
  }

  // ── 辅助批次调度 ──────────────────────────────────────────────────
  // 批次启动：首次连接按单个种类逐项立即入队（便于核对每类数据的帧长）；
  // 之后按 AUX_STAGGER_MS 把各组合组摊到 30s 内
  _startAuxBatch(now) {
    const stagger = CFG.AUX_STAGGER_MS
      || Math.round(CFG.AUX_POLL_INTERVAL_MS / this._auxGroups.length);
    const immediate = this._auxFirstBatch;
    this._auxFirstBatch = false;
    this._auxFrameBytes = 0;
    const groups = immediate
      ? this._firstKinds.map(function (k) { return [k]; })
      : this._auxGroups;
    this._auxQueue = groups.map((kinds, i) => ({
      kinds: kinds,
      label: kinds.join('+'),
      notBefore: immediate ? 0 : now + i * stagger,
    }));
    this._nextAuxAt = now + CFG.AUX_POLL_INTERVAL_MS;
    this._log('辅助批次: ' + groups.map(function (g) { return g.join('+'); }).join(' / ')
      + (immediate ? '（首轮逐项立即）' : '（每 ' + stagger + 'ms 一组）'));
  }

  // 取出一个已到发送时间的辅助任务；失败重排的任务按 notBefore 延后
  _takeAuxJob(now) {
    if (this._auxQueue.length === 0) return null;
    const job = this._auxQueue[0];
    if (job.notBefore > now) return null;
    this._auxQueue.shift();
    return job;
  }

  // 辅助组失败：排到队尾，稍后重试（不影响同批次其他组）
  _requeueAux(kinds, delayMs) {
    const label = kinds.join('+');
    for (let i = 0; i < this._auxQueue.length; i++) {
      if (this._auxQueue[i].label === label) return;
    }
    this._auxQueue.push({
      kinds: kinds,
      label: label,
      notBefore: nowMs() + (delayMs || CFG.POLL_RETRY_MS),
    });
  }

  // ── 握手 ──────────────────────────────────────────────────────────
  _sendHandshake() {
    if (!this._priv) return;
    this._hsTries++;
    this.stats.hsSent++;
    this._challenge = sessionCrypto.fillRandom(16);
    this._routing = sessionCrypto.fillRandom(4);
    const body = pb.buildHandshakeRequest(this._pub, this._routing, this._challenge);
    const delay = this._hsTries <= CFG.HANDSHAKE_MAX_RETRY
      ? CFG.HANDSHAKE_RETRY_MS : CFG.HANDSHAKE_RETRY_LONG_MS;
    this._nextHsAt = nowMs() + delay;
    const st = this._link.stats || {};
    this._log('发送握手请求 #' + this._hsTries + '（已收 '
      + (st.rxFrames || 0) + ' 帧/' + (st.rxBytes || 0) + 'B）');
    this._send(pb.frameOf(body)).catch((e) => this._log('握手发送失败: ' + e.message));
  }

  _handleHandshakeResponse(frame, rm) {
    // 车端若回显 request_uuid（=challenge），先丢弃过期响应，
    // 避免旧握手响应把界面重新拉回未配对状态。
    if (rm.requestUuid && rm.requestUuid.length && this._challenge
      && !bytesEqual(rm.requestUuid, this._challenge)) {
      this.stats.staleResp++;
      this._logThrottled('丢弃过期握手响应（challenge 不匹配）', 5000);
      return;
    }
    const res = this._session.completeHandshake(
      this._priv, this._challenge, rm.sessionInfo, rm.sessionInfoTag);
    if (res.ok) {
      // 握手成功 = 本机公钥已被车端接受。
      // 只有「车端已回配钥终态成功，正在等握手确认」时才提示 KEY ADDED，
      // 避免普通重连/终态重播误报配钥成功（对齐 TeslaBleBackend onCryptoSession）。
      const pairVerified = this._pairAwaitSession;
      this._notPaired = false;
      this._pairWaitNfc = false;
      this._pairDone = false;
      this._pairAwaitSession = false;
      this._pairAwaitInfo = 0;
      this._pairTerminalHandled = false;
      this._pairTerminalOp = 0;
      this._pairTerminalInfo = 0;
      this._pairSends = 0;
      this._pairStartedAt = 0;
      this._hasSession = true;
      this._hsTries = 0;
      this.stats.hsOk++;
      this._parser.setHandshakeDone(true);
      this._pollPending = null;
      this._nextDriveAt = nowMs() + 100;
      this._auxQueue = [];
      this._nextAuxAt = nowMs() + 400; // 会话建立后稍作停顿即发起首轮辅助批次
      this._log('握手成功 counter=' + res.counter + ' K=' + (res.keyFingerprint || 0).toString(16));
      if (pairVerified) {
        this._log('配钥成功：加密握手已建立，钥匙已生效');
        this._emit({ type: 'pairing', op: OP_OK, info: 0, terminal: true, phase: 'ok' });
      }
      this._emit({ type: 'session', ok: true });
    } else if (res.notPaired) {
      if (this._pairAwaitSession) {
        // 车端说已配对但握手仍被拒：钥匙尚未真正生效，按失败收尾
        const info = this._pairAwaitInfo;
        this._pairAwaitSession = false;
        this._pairAwaitInfo = 0;
        this._pairDone = true;
        this._notPaired = true;
        this._pairSends = 0;
        this._pairStartedAt = 0;
        this._nextHsAt = nowMs() + CFG.HANDSHAKE_RETRY_LONG_MS;
        this._log('配钥确认失败：车端仍未登记本机公钥');
        this._emit({ type: 'pairing', op: OP_ERROR, info: info || 0, terminal: true,
          phase: 'failed', reason: pairInfoText(info) });
        return;
      }
      if (this._notPaired) {
        // 配钥流程进行中：延迟到达的重复 not-paired，不重置倒计时/轮次
        this._logThrottled('车端仍未登记本机公钥（配钥流程继续）', 5000);
      } else {
        this._log(res.reason);
        this._enterNotPaired();
      }
    } else {
      this._log('握手失败: ' + res.reason);
      if (!this._notPaired) this._emit({ type: 'session', ok: false, reason: res.reason });
    }
  }

  // 车端 KEY_NOT_ON_WHITELIST：进入 add-key-request 流程。
  // 已在进行中的重复信号直接忽略（对齐 onNotPaired），避免打断发送节奏。
  _enterNotPaired() {
    if (this._notPaired) return;
    this._notPaired = true;
    this._pairDone = false;
    this._pairAwaitSession = false;
    this._pairAwaitInfo = 0;
    this._pairTerminalHandled = false;
    this._pairTerminalOp = 0;
    this._pairTerminalInfo = 0;
    this._pairSends = 0;
    this._pairStartedAt = nowMs();
    this._nextPairAt = nowMs() + 200;
    this._pairWaitNfc = false;
    this._pairWaitLogged = false;
    this._emit({ type: 'notPaired' });
  }

  // ── 配钥（明文 add-key-request）───────────────────────────────────
  _sendPairingRequest() {
    if (!this._priv) return;
    this._pairSends++;
    this._nextPairAt = nowMs() + CFG.PAIR_RETRY_MS;
    // 超时基准：最后一次发送时刻（车端 ~30s 刷卡窗口从收到请求开始算）
    this._pairStartedAt = nowMs();
    // 新一轮贴卡：允许重新处理下一条配钥终态（车端可能重播上一轮终态）
    this._pairTerminalHandled = false;
    this._pairTerminalOp = 0;
    this._pairTerminalInfo = 0;
    this._pairAwaitSession = false;
    const body = pb.buildPairingRequest(this._pub, CFG.PAIR_ROLE, CFG.PAIR_FORM_FACTOR);
    this._log('发送 add-key-request #' + this._pairSends + '/' + CFG.PAIR_MAX_SENDS
      + ' → 请把 NFC 卡贴到中控台读卡区');
    // 真车不一定回 OPERATIONSTATUS_WAIT（很多车型只在中控弹确认框），
    // 所以贴卡倒计时从「请求已发出」就开始，不能等 WAIT 回包，否则界面一直停在发送态。
    this._emit({ type: 'pairing', phase: 'sending',
      sends: this._pairSends, maxSends: CFG.PAIR_MAX_SENDS,
      waitMs: CFG.PAIR_TAP_WINDOW_MS || CFG.PAIR_WAIT_TIMEOUT_MS });
    this._send(pb.frameOf(body)).catch((e) => this._log('配钥发送失败: ' + e.message));
  }

  // 配钥状态机，对齐 TeslaBleBackend TeslaClient::onPairingStatus：
  // - 只接受本次流程已发出请求后的状态；车端会每秒重播，终态只处理一次
  // - 非终态 WAIT(1) 只表示车端已受理，不做「已刷卡」判断
  // - 终态成功回包后不立即提示成功，等加密握手确认（_pairAwaitSession）
  // - info=25/26（等待超时）自动 3s 后重发；其他失败停止等人工处理
  _onPairingStatus(st) {
    if (!this._notPaired || this._pairSends === 0 || this._pairDone) return;

    if (!st.terminal) {
      if (st.opStatus === OP_WAIT) {
        this._pairWaitNfc = true;
        if (!this._pairWaitLogged) {
          this._pairWaitLogged = true;
          this._log('车辆已受理配钥请求，继续等待 NFC 卡授权（中控台轻点钥匙卡）');
          this._emit({ type: 'pairing', op: st.opStatus, info: st.info, terminal: false,
            phase: 'waiting', waitMs: CFG.PAIR_TAP_WINDOW_MS || CFG.PAIR_WAIT_TIMEOUT_MS });
        }
      }
      return;
    }

    // 车端会每秒重播同一条终态，同一轮配钥只处理一次，避免界面反复跳变
    if (this._pairTerminalHandled && st.opStatus === this._pairTerminalOp
      && st.info === this._pairTerminalInfo) return;
    this._pairTerminalHandled = true;
    this._pairTerminalOp = st.opStatus;
    this._pairTerminalInfo = st.info;

    this._pairDone = true;
    this._pairWaitNfc = false;

    if (st.opStatus === OP_OK && st.info === 0) {
      this._notPaired = false;
      this._nextHsAt = nowMs() + 300;
      // 车端说成功了，但「钥匙真的生效」要等随后的加密握手。
      // 先保持贴卡画面，握手成功后才切 KEY ADDED，防止误报/重播造成闪屏。
      this._pairAwaitSession = true;
      this._pairAwaitInfo = 0;
      this._log('车端已回配钥成功，等待加密握手确认');
      this._emit({ type: 'pairing', op: OP_OK, info: 0, terminal: true, phase: 'verifying',
        reason: '车端已受理，正在确认钥匙是否生效…' });
      return;
    }

    // 该公钥已在白名单：直接重新握手确认（成功后再提示配钥成功）
    if (st.info === 13) {
      this._notPaired = false;
      this._nextHsAt = nowMs() + 300;
      this._pairAwaitSession = true;
      this._pairAwaitInfo = 13;
      this._log('车端提示公钥已在白名单，重新握手确认');
      this._emit({ type: 'pairing', op: st.opStatus, info: 13, terminal: true,
        phase: 'verifying', reason: '公钥已在白名单，正在确认钥匙…' });
      return;
    }

    // 车端等待贴卡/中控确认超时（25/26）：提示已消失，3s 后自动重新挂起一轮
    if (st.info === 25 || st.info === 26) {
      this._pairDone = false;
      this._pairWaitNfc = false;
      this._pairWaitLogged = false;
      this._pairSends = 0;
      this._pairStartedAt = nowMs();
      this._nextPairAt = nowMs() + 3000;
      this._log('车端等待超时 info=' + st.info + '，3s 后重新发起（请贴卡后看屏幕确认）');
      this._emit({ type: 'pairing', op: st.opStatus, info: st.info, terminal: true,
        phase: 'roundRestart', waitMs: 3000, reason: pairInfoText(st.info) });
      return;
    }

    const reason = pairInfoText(st.info);
    this._log('配钥失败 opStatus=' + st.opStatus + ' info=' + st.info + '（' + reason + '）');
    // 保留 _notPaired，等人工处理后重连/重试；长间隔握手仍会继续尝试
    this._nextHsAt = nowMs() + CFG.HANDSHAKE_RETRY_LONG_MS;
    this._emit({ type: 'pairing', op: st.opStatus, info: st.info, terminal: true,
      phase: 'failed', reason: reason });
  }

  // ── 加密轮询（drive 高频 + 辅助批次，共用串行化在途保护）───────────
  // kindOrKinds：域数组（如 ['drive','closures']、['charge']），
  // 一条请求带多个子消息；含 drive 的那条走高频周期，其余走辅助批次周期。
  _sendPoll(kindOrKinds) {
    if (!this._priv) return;
    const kinds = Array.isArray(kindOrKinds) ? kindOrKinds : [kindOrKinds];
    const label = kinds.join('+');
    const isDrive = kinds.indexOf('drive') >= 0;
    const plain = pb.buildGetVehicleDataAction(kinds);
    const sealed = this._session.sealCommand(plain, sessionCrypto.FLAG_ENCRYPT_RESPONSE);
    if (!sealed) return;
    const uuid = sessionCrypto.fillRandom(16);
    const body = pb.buildGetVehicleData({
      ciphertext: sealed.ciphertext,
      epoch: this._session.epoch,
      nonce: sealed.nonce,
      counter: sealed.counter,
      expiresAt: sealed.expiresAt,
      tag: sealed.tag,
      routing: this._routing,
      pub: this._pub,
      flags: sessionCrypto.FLAG_ENCRYPT_RESPONSE,
      uuid: uuid,
    });
    const pending = {
      reqTag: sealed.tag,
      counter: sealed.counter,
      uuid: uuid,
      kind: label,
      kinds: kinds,
      sentAt: nowMs(),
    };
    const framed = pb.frameOf(body);
    this._lastTxFrameLen = framed.length;
    this._lastTxKind = label;
    this._pollPending = pending;
    this.stats.cmdsSent++;
    // Drive 发送即排下一周期（正常响应到达时会再次重排）；
    // 辅助批次的 30s 周期在入队时已排好，这里不再改动
    if (isDrive) {
      this._nextDriveAt = nowMs() + CFG.DRIVE_POLL_INTERVAL_MS;
    }
    this._logRequestFrameSize(label, plain.length, sealed.ciphertext.length, framed.length, !isDrive);
    this._send(framed).then(() => {
      // 分片写入可能耗时，写完后重新起算响应等待，避免把发送时间算进超时
      if (this._pollPending === pending) pending.sentAt = nowMs();
    }).catch((e) => {
      // 只清理自己这条命令：若已超时并发出下一条，不能误清新命令的 pending
      if (this._pollPending === pending) {
        this._pollPending = null;
        this._scheduleNextPoll(pending, CFG.POLL_RETRY_MS);
      }
      this._log('轮询发送失败: ' + e.message);
    });
  }

  // 调试：打印每条请求的字节明细（不输出明文内容）。
  // 帧长 = 2B 长度前缀 + RoutableMessage（含签名、公钥、uuid），
  // 分片大小 = 链路 MTU-3（BleLink.chunkSize），帧长 ≤ 分片大小即一次写入完成。
  // drive 是 300ms 一条，按 10s 节流；辅助批次额外累计本批体积。
  _logRequestFrameSize(kind, plainLen, cipherLen, frameLen, isAux) {
    if (isAux) {
      this._auxFrameBytes += frameLen;
    } else {
      const t = nowMs();
      if (t - this._lastTxLogAt < 10000) return;
      this._lastTxLogAt = t;
    }
    const chunk = (this._link && this._link.chunkSize) || 0;
    let msg = '请求 ' + kind + ': 明文 ' + plainLen + 'B → 密文 ' + cipherLen
      + 'B → 帧 ' + frameLen + 'B';
    if (chunk > 0) {
      msg += frameLen <= chunk
        ? '（分片 ' + chunk + 'B，1 包，余量 ' + (chunk - frameLen) + 'B）'
        : '（分片 ' + chunk + 'B，' + Math.ceil(frameLen / chunk) + ' 包，超出 '
          + (frameLen - chunk) + 'B）';
    }
    if (isAux) msg += '；本批累计 ' + this._auxFrameBytes + 'B';
    this._log(msg);
  }

  // ── 加密帧处理 ────────────────────────────────────────────────────
  _handleEncFrame(frame) {
    // 帧长 = RoutableMessage + 2B 长度前缀（解析器已剥掉前缀），供响应体积日志使用
    this._rxFrameLen = frame.length + 2;
    const rm = pb.parseRoutable(frame);
    if (!rm) {
      this.stats.dropped++;
      this._logThrottled('无法解析的 RoutableMessage（已丢 ' + this.stats.dropped + '）', 5000);
      return;
    }

    if (rm.sessionInfo) {
      if (!this._priv) return;
      this._handleHandshakeResponse(frame, rm);
      return;
    }

    if (!this._hasSession) {
      this._handlePreSession(rm);
      return;
    }

    // 已建立会话
    if (rm.fault !== FAULT_NONE) {
      // 迟到命令的 fault 不能影响当前在途命令（否则会清空 pending 并触发失步）
      if (this._isStaleResponse(rm)) {
        this.stats.staleResp++;
        this._logThrottled('丢弃迟到 fault 响应（累计 ' + this.stats.staleResp + '）', 5000);
        return;
      }
      this._handleFault(rm.fault);
      return;
    }

    if (rm.ciphertext && rm.resp) {
      this._handleEncryptedResponse(rm);
      return;
    }

    if (rm.ciphertext && rm.fromDomain === 2) {
      // VCSEC 明文：配钥终态可能晚于会话建立到达
      const st = pb.parsePairingStatus(rm.ciphertext);
      if (st && st.found) this._onPairingStatus(st);
      return;
    }

    if (rm.ciphertext) {
      // 老固件忽略 FLAG_ENCRYPT_RESPONSE：负载直接是明文 CarServer.Response。
      // 这类响应没有 resp 签名数据，同样要按“命令完成”处理在途 pending，
      // 否则 pending 会一直挂到超时，表现为轮询响应超时后数据不再刷新。
      if (this._isStaleResponse(rm)) {
        this.stats.staleResp++;
        this._logThrottled('丢弃迟到明文响应（累计 ' + this.stats.staleResp + '）', 5000);
        return;
      }
      const pending = this._pollPending;
      if (pending) {
        this._completePoll(pending);
        // 老固件：payload 就是明文 CarServer.Response，密文长度即明文长度
        this._logRxFrameSize(pending.kind, rm.ciphertext.length, rm.ciphertext);
      } else {
        this._logRxFrameSize('未匹配', rm.ciphertext.length, rm.ciphertext);
      }
      this._applyVehicleData(rm.ciphertext);
    }
  }

  _handlePreSession(rm) {
    if (rm.fault !== FAULT_NONE) {
      if (!rm.ciphertext
        && (rm.fault === FAULT_UNKNOWN_KEY_ID || rm.fault === FAULT_INACTIVE_KEY)) {
        // 本机公钥不在车端白名单：进入配钥；重复信号由 _enterNotPaired 忽略
        this._logThrottled('车辆不认识本机公钥 fault=' + rm.fault + '（未配对）', 5000);
        this._enterNotPaired();
        return;
      }
      this._logFault(rm.fault, '握手前');
      return;
    }
    // 未握手：只关心配钥状态。车端可能把 CommandStatus 放在 payload
    // （裸 CommandStatus / FromVCSECMessage），也可能不带 RoutableMessage 外壳，
    // 统一交给 parsePairingStatus，不要求 fromDomain == VCSEC（对齐 TeslaCrypto.cpp）。
    if (rm.ciphertext) {
      const st = pb.parsePairingStatus(rm.ciphertext);
      if (st && st.found && (st.opStatus !== 0 || st.terminal)) {
        this._onPairingStatus(st);
      }
      return;
    }
    // 其他握手前帧（普通 VCSEC 状态广播等）静默忽略
  }

  _handleFault(fault) {
    const pending = this._pollPending;
    this._logFault(fault, '命令 ' + ((pending && pending.kind) || '-'));
    this._pollPending = null;
    if (fault === FAULT_UNKNOWN_KEY_ID || fault === FAULT_INACTIVE_KEY) {
      // 会话中途钥匙被移除等；进入配钥流程
      this._hasSession = false;
      this._parser.setHandshakeDone(false);
      this._enterNotPaired();
      return;
    }
    if (DESYNC_FAULTS.indexOf(fault) >= 0) {
      // 会话失步：重新握手
      this._hasSession = false;
      this._session.reset();
      this._parser.setHandshakeDone(false);
      this._nextHsAt = nowMs() + 500;
      this._emit({ type: 'session', ok: false, reason: FAULT_NAMES[fault] || ('fault=' + fault) });
      return;
    }
    this._scheduleNextPoll(pending, CFG.POLL_RETRY_MS);
    this._emit({ type: 'fault', fault });
  }

  _handleEncryptedResponse(rm) {
    const pending = this._pollPending;
    if (!pending) return; // 无在途命令的响应（重复/迟到响应）丢弃
    // 车端若回显 request_uuid，先判断归属：迟到的旧响应不能拿去解密当前命令，
    // 否则认证失败会误伤当前在途命令，形成“响应总是晚一步”的死循环。
    if (this._isStaleResponse(rm)) {
      this.stats.staleResp++;
      this._logThrottled('丢弃迟到响应（request_uuid 不匹配，累计 '
        + this.stats.staleResp + '）', 5000);
      return;
    }
    const resp = rm.resp;
    if (!resp || !resp.nonce || resp.nonce.length !== 12 || !resp.tag || resp.tag.length !== 16) {
      this.stats.respFail++;
      this._logThrottled('响应签名字段非法（累计 ' + this.stats.respFail + '）', 3000);
      // 保留在途命令，交给超时重试；立即清空会让紧随其后的真实响应被丢弃
      return;
    }
    const plain = this._session.openResponse(
      rm.ciphertext, resp.nonce, resp.counter, resp.tag, rm.fault, rm.flags, pending.reqTag);
    if (!plain) {
      this.stats.respFail++;
      this._logThrottled('响应解密/认证失败（累计 ' + this.stats.respFail + '）', 3000);
      // 同样保留 pending：可能只是上一条超时命令的迟到响应，真实响应还在路上
      return;
    }
    this._completePoll(pending);
    this._logRxFrameSize(pending.kind, rm.ciphertext.length, plain);
    this._applyVehicleData(plain);
  }

  // 调试：打印收到的响应字节数，用于判断合并多条请求后响应是否超 MTU
  // （车端会回 fault=25）。
  // 帧长 = RoutableMessage + 2B 长度前缀；密文 = body 里的 payload 字段；
  // 明文 = 解密后的 CarServer.Response —— 合并多域时叠加的是这一层。
  // drive 是 300ms 一条，按 10s 节流；辅助批次 30s 一条，不输出明文内容。
  _logRxFrameSize(label, cipherLen, plain) {
    const isDrive = label.indexOf('drive') >= 0;
    if (isDrive) {
      const t = nowMs();
      if (t - this._lastRxLogAt < 10000) return;
      this._lastRxLogAt = t;
    }
    const plainLen = plain ? plain.length : 0;
    const frameLen = this._rxFrameLen || 0;
    const chunk = (this._link && this._link.chunkSize) || 0;
    let msg = '响应 ' + label + ': 帧 ' + frameLen + 'B（密文 ' + cipherLen
      + 'B） → 明文 ' + plainLen + 'B';
    if (chunk > 0) {
      msg += frameLen <= chunk
        ? '（分片 ' + chunk + 'B，1 包，余量 ' + (chunk - frameLen) + 'B）'
        : '（分片 ' + chunk + 'B，' + Math.ceil(frameLen / chunk) + ' 包，超出 '
          + (frameLen - chunk) + 'B）';
    }
    this._log(msg);
  }

  // ── 明文 CarServer.Response → 车辆状态 ───────────────────────────
  _applyVehicleData(plain) {
    const dec = parseCarServerResponse(plain);
    if (!dec || !dec.ok) {
      this.stats.decodeFail++;
      this._logThrottled('CarServer.Response 解码失败（累计 ' + this.stats.decodeFail + '）', 5000);
      return;
    }
    const vd = dec.vehicleData;
    if (!vd) {
      if (dec.actionOk === false) this._log('命令被车端拒绝（actionStatus ERROR）');
      return;
    }
    const upd = {};
    if (vd.drive) {
      if (vd.drive.speedMph !== undefined && isFinite(vd.drive.speedMph)) {
        upd.speedKmh = vd.drive.speedMph * MILES_TO_KM;
      }
      if (vd.drive.powerKw !== undefined) upd.motorPowerKw = vd.drive.powerKw;
      if (vd.drive.gear) upd.gear = vd.drive.gear;
    }
    if (vd.charge) {
      if (vd.charge.soc !== undefined) upd.batteryLevel = vd.charge.soc;
      if (vd.charge.rangeMiles !== undefined && isFinite(vd.charge.rangeMiles)) {
        upd.batteryRangeKm = vd.charge.rangeMiles * MILES_TO_KM;
      }
      if (vd.charge.charging !== undefined) upd.charging = vd.charge.charging;
      if (vd.charge.chargePowerKw !== undefined) upd.chargePowerKw = vd.charge.chargePowerKw;
    }
    if (vd.climate) {
      if (vd.climate.insideTemp !== undefined) upd.insideTemp = vd.climate.insideTemp;
      if (vd.climate.outsideTemp !== undefined) upd.outsideTemp = vd.climate.outsideTemp;
    }
    if (vd.closures) {
      if (vd.closures.doors) upd.doors = vd.closures.doors;
      if (vd.closures.locked !== undefined) upd.locked = vd.closures.locked;
    }
    if (vd.tirePressure && vd.tirePressure.tpms) upd.tpms = vd.tirePressure.tpms;
    if (vd.location) {
      if (vd.location.latitude !== undefined && isFinite(vd.location.latitude)) upd.latitude = vd.location.latitude;
      if (vd.location.longitude !== undefined && isFinite(vd.location.longitude)) upd.longitude = vd.location.longitude;
      if (vd.location.locationName !== undefined) upd.locationName = vd.location.locationName;
    }
    this._vstate.applyPartial(upd);
    this._emit({ type: 'data' });
  }

  // ── 发送与工具 ────────────────────────────────────────────────────
  // 判断响应是否属于已超时/更早的命令：仅当车端回显 request_uuid 且与在途
  // 命令不一致时成立。真车通常不回显该字段，此时返回 false，由调用方按
  // “保留 pending、等超时”的保守策略处理。
  _isStaleResponse(rm) {
    const pending = this._pollPending;
    if (!pending || !pending.uuid || pending.uuid.length === 0) return false;
    if (!rm || !rm.requestUuid || rm.requestUuid.length === 0) return false;
    return !bytesEqual(rm.requestUuid, pending.uuid);
  }

  // 响应超时上限（自适应后的最大值）
  _maxPollTimeoutMs() {
    const base = CFG.POLL_RESPONSE_TIMEOUT_MS;
    return Math.max(base, CFG.POLL_RESPONSE_TIMEOUT_MAX_MS || base * 4);
  }

  // 当前有效响应超时：基准值、3×实测 RTT、连续超时倍率三者取最大后封顶
  _effectivePollTimeoutMs() {
    const base = CFG.POLL_RESPONSE_TIMEOUT_MS;
    const rttBased = this._pollRttEwma > 0 ? this._pollRttEwma * 3 : 0;
    const backoffBased = base * this._pollTimeoutBackoff;
    return Math.min(this._maxPollTimeoutMs(), Math.max(base, rttBased, backoffBased));
  }

  // 连续超时：放宽阈值（×1.5，封顶），给慢链路一次成功机会
  _bumpPollTimeout() {
    const maxFactor = this._maxPollTimeoutMs() / CFG.POLL_RESPONSE_TIMEOUT_MS;
    this._pollTimeoutBackoff = Math.min(this._pollTimeoutBackoff * 1.5, maxFactor);
  }

  // 一条轮询命令成功完成（加密或明文响应）：清在途、记 RTT、重排 Drive。
  // 辅助批次在入队时已排好 30s 周期，这里不改动。
  _completePoll(pending) {
    if (this._pollPending === pending) this._pollPending = null;
    this._notePollRtt(pending.sentAt);
    this.stats.respOk++;
    if (this._isDrivePoll(pending)) {
      this._nextDriveAt = nowMs() + CFG.DRIVE_POLL_INTERVAL_MS;
    }
  }

  // 这条命令是否属于高频轮询（含 drive 域）：决定超时/完成时重排 drive 周期
  _isDrivePoll(pending) {
    if (!pending) return false;
    if (pending.kinds) return pending.kinds.indexOf('drive') >= 0;
    return pending.kind === 'drive';
  }

  // 成功响应：记录 RTT 滑动平均并复位连续超时倍率
  _notePollRtt(sentAt) {
    const rtt = Math.max(0, nowMs() - sentAt);
    this.stats.lastRttMs = rtt;
    this._pollRttEwma = this._pollRttEwma > 0
      ? this._pollRttEwma * 0.8 + rtt * 0.2
      : rtt;
    this._pollTimeoutBackoff = 1;
  }

  // 失败重排（含 drive 的高频组按 drive 周期；辅助组放回批次队列稍后重试）
  // pending 可以是 pending 对象、组数组或旧式 kind 字符串
  _scheduleNextPoll(pending, ms) {
    const kind = typeof pending === 'string' ? pending : (pending && pending.kind);
    const kinds = (pending && pending.kinds) || (kind ? [kind] : ['drive']);
    if (!kind || kinds.indexOf('drive') >= 0) {
      this._nextDriveAt = nowMs() + ms;
      return;
    }
    this._requeueAux(kinds, ms);
  }

  _send(framed) {
    return this._link.send(framed);
  }

  _log(msg) { this._onLog(msg); }

  _logThrottled(msg, intervalMs) {
    const now = nowMs();
    if (now - this._lastFaultLogAt >= intervalMs) {
      this._lastFaultLogAt = now;
      this._log(msg);
    }
  }

  _logFault(fault, prefix) {
    const name = FAULT_NAMES[fault] || ('fault=' + fault);
    if (fault === FAULT_RESPONSE_MTU_EXCEEDED) {
      this._logThrottled(prefix + ' fault=25 响应超过 MTU（上次请求 ' + (this._lastTxKind || '-')
        + ' 帧 ' + (this._lastTxFrameLen || 0) + 'B；检查连接 MTU 或减少请求字段）', 5000);
      return;
    }
    this._log(prefix + ' fault=' + fault + ' (' + name + ')');
    this._emit({ type: 'fault', fault });
  }

  _emit(ev) { this._onEvent(ev); }

  // 调试：客户端公钥 hex
  pubHex() { return this._pub ? toHex(this._pub) : ''; }
}

module.exports = { TeslaClient };
