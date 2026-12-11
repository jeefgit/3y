// UI 模型映射：VehicleState 快照 → 仪表页面模型（含降级 '--' 规则与页面状态机）
'use strict';

const STALE_TEXT = '--';

function fmtNum(v, digits, fresh) {
  if (!fresh || v === null || v === undefined || isNaN(v)) return STALE_TEXT;
  return Number(v).toFixed(digits);
}

function fmtInt(v, fresh) {
  if (!fresh || v === null || v === undefined || isNaN(v)) return STALE_TEXT;
  return String(Math.round(v));
}

// 充电完成时间估算：假设 62kWh 电池组，按当前充电功率折算剩余百分比耗时
// 前提：车端正在充电且功率 > 0，否则降级显示 '--'
const BATTERY_KWH = 62;

function chargeEtaText(snap, fresh) {
  if (!fresh) return STALE_TEXT;
  const power = snap.chargePowerKw;
  const soc = snap.batteryLevel;
  if (!snap.charging || power === null || power === undefined || isNaN(power)
    || power <= 0 || soc === null || soc === undefined || isNaN(soc)) {
    return STALE_TEXT;
  }
  const pctPerHour = (power / BATTERY_KWH) * 100;
  const remainPct = Math.max(0, 100 - soc);
  const mins = Math.round((remainPct / pctPerHour) * 60);
  if (!isFinite(mins) || mins <= 0) return STALE_TEXT;
  if (mins >= 60) return Math.floor(mins / 60) + 'h' + (mins % 60) + 'm';
  return mins + 'min';
}

// ═══════════════════════════════════════════════════════════
// 角度说明：用户角度为汽车仪表定义（12点钟=0°，顺时针）
// 转换 CSS conic-gradient (水平右=0°,顺时针)： css = (user - 90 + 360) % 360
// ───────────────────────────────────────────────────────────
// 速度：用户 315°(10:30/左上) → 90°(3:00/水平右)  =  CSS 225° → 0°  跨度 135°
// 功率零点：用户 180°(6:00/正下) = CSS 90°
// 功率正：从零点向用户 135°(4:30/右下) 展开  =  CSS 90° → 45°（逆时针，用 from 前移模拟）
// 功率负：从零点向用户 225°(7:30/左下) 展开  =  CSS 90° → 135°（顺时针）
// ═══════════════════════════════════════════════════════════

const MAX_SPEED = 140;
const SPEED_FROM = 225;   // CSS 225°（用户 315°）
const SPEED_SPAN = 135;   // → CSS 0°（用户 90°）
const SEG_GREEN_MAX = 60;
const SEG_YELLOW_MAX = 90;

const POWER_ZERO = 90;       // CSS 90°（用户 180° / 6:00）：正负功率共用零点

const MAX_POWER_POS = 100;   // kW
const POWER_POS_SPAN = 45;   // 零点 → CSS 45°（用户 135°）

const MAX_POWER_NEG = 80;    // kW (绝对值)
const POWER_NEG_SPAN = 45;   // 零点 → CSS 135°（用户 225°）

function buildSpeedArcStyle(speedVal) {
  if (speedVal === null || speedVal === undefined) return '';
  const v = Math.max(0, Math.min(MAX_SPEED, speedVal));
  const endA = (v / MAX_SPEED) * SPEED_SPAN;
  const seg1End = (SEG_GREEN_MAX / MAX_SPEED) * SPEED_SPAN;   // 60 → 57.9°
  const seg2End = (SEG_YELLOW_MAX / MAX_SPEED) * SPEED_SPAN;  // 90 → 86.8°

  const C_GREEN = '#49BC7D';
  const C_YELLOW = '#E5B33D';
  const C_RED = '#FF453A';

  const parts = ['conic-gradient(from ' + SPEED_FROM + 'deg at 50% 50%, transparent 0deg'];

  if (endA <= seg1End) {
    parts.push(C_GREEN + ' 0deg');
    parts.push(C_GREEN + ' ' + endA.toFixed(2) + 'deg');
  } else if (endA <= seg2End) {
    parts.push(C_GREEN + ' 0deg');
    parts.push(C_GREEN + ' ' + seg1End.toFixed(2) + 'deg');
    parts.push(C_YELLOW + ' ' + seg1End.toFixed(2) + 'deg');
    parts.push(C_YELLOW + ' ' + endA.toFixed(2) + 'deg');
  } else {
    parts.push(C_GREEN + ' 0deg');
    parts.push(C_GREEN + ' ' + seg1End.toFixed(2) + 'deg');
    parts.push(C_YELLOW + ' ' + seg1End.toFixed(2) + 'deg');
    parts.push(C_YELLOW + ' ' + seg2End.toFixed(2) + 'deg');
    parts.push(C_RED + ' ' + seg2End.toFixed(2) + 'deg');
    parts.push(C_RED + ' ' + endA.toFixed(2) + 'deg');
  }

  parts.push('transparent ' + endA.toFixed(2) + 'deg, transparent 360deg)');
  return 'background: ' + parts.join(', ');
}

function buildPowerArcStyle(powerKw) {
  if (powerKw === null || powerKw === undefined || isNaN(powerKw)) return '';
  if (powerKw >= 0) {
    // 正输出：零点 6:00(CSS 90°) 固定不动，随功率增大向 4:30(CSS 45°) 展开。
    // conic-gradient 只能顺时针扫，所以把起始角前移 endA，颜色段正好落在 [90-endA, 90]。
    const endA = (Math.min(powerKw, MAX_POWER_POS) / MAX_POWER_POS) * POWER_POS_SPAN;
    if (endA === 0) return '';
    const fromA = POWER_ZERO - endA;
    return 'background: conic-gradient(from ' + fromA.toFixed(2) + 'deg at 50% 50%, ' +
           '#FF6B35 0deg, #FF6B35 ' + endA.toFixed(2) + 'deg, transparent ' +
           endA.toFixed(2) + 'deg, transparent 360deg)';
  } else {
    // 负回收：零点 6:00(CSS 90°) 固定，向 7:30(CSS 135°) 展开
    const absKw = Math.min(Math.abs(powerKw), MAX_POWER_NEG);
    const endA = (absKw / MAX_POWER_NEG) * POWER_NEG_SPAN;
    if (endA === 0) return '';
    return 'background: conic-gradient(from ' + POWER_ZERO + 'deg at 50% 50%, ' +
           '#3EC7C5 0deg, #3EC7C5 ' + endA.toFixed(2) + 'deg, transparent ' +
           endA.toFixed(2) + 'deg, transparent 360deg)';
  }
}

// 门序：0=左前 1=右前 2=左后 3=右后 4=前备箱 5=后备箱
const DOOR_NAMES = ['FL', 'FR', 'RL', 'RR', 'FRUNK', 'TRUNK'];

function build(vs) {
  const { snap, fresh, link } = vs;
  const ready = link.ready;

  // 页面状态机：未就绪 → link 页；就绪后 charging ? charge : drive
  let page = 'link';
  if (ready) {
    page = fresh.charge && snap.charging ? 'charge' : 'drive';
  }

  const model = {
    page,
    linkState: link.state,
    linkDetail: link.detail,
    ready,
    locked: ready && fresh.doors ? snap.locked : null,
    vin: null,
  };

  // 行驶页
  const driveFresh = ready && fresh.drive;
  const battFresh = ready && fresh.battery;
  const gearFresh = ready && fresh.gear;
  // 功率条（WXML 渲染）：-100~100 kW，输出=红 / 回收=绿
  const powerKw = driveFresh ? snap.motorPowerKw : null;
  const hasPower = powerKw !== null && powerKw !== undefined && !isNaN(powerKw);
  model.drive = {
    speedText: fmtInt(snap.speedKmh, driveFresh),
    speedVal: driveFresh ? Math.max(0, Math.min(150, snap.speedKmh || 0)) : null,
    gearText: gearFresh ? (snap.gear || STALE_TEXT) : STALE_TEXT,
    powerKw: powerKw,
    powerText: fmtNum(powerKw, 1, driveFresh),
    hasPower: hasPower,
    powerPct: hasPower ? Math.round(Math.abs(Math.max(-100, Math.min(100, powerKw)))) : 0,
    powerDir: !hasPower || powerKw === 0 ? null : (powerKw > 0 ? 'out' : 'regen'),
    socText: fmtInt(snap.batteryLevel, battFresh),
    socVal: battFresh ? snap.batteryLevel : null,
    rangeText: fmtInt(snap.batteryRangeKm, battFresh),
  };

  // WXML 内联样式串预生成（避免 VS Code 对 style="{{}}" 的 CSS 误报）
  model.drive.powerOutStyle = 'width: ' + (model.drive.powerDir === 'out' ? model.drive.powerPct : 0) + '%';
  model.drive.powerRegenStyle = 'width: ' + (model.drive.powerDir === 'regen' ? model.drive.powerPct : 0) + '%';
  model.drive.speedArcStyle = buildSpeedArcStyle(model.drive.speedVal);
  model.drive.powerArcStyle = buildPowerArcStyle(model.drive.powerKw);

  // 充电页
  model.charge = {
    socText: fmtInt(snap.batteryLevel, battFresh),
    socVal: battFresh ? snap.batteryLevel : null,
    powerText: fmtNum(snap.chargePowerKw, 1, ready && fresh.charge),
    rangeText: fmtInt(snap.batteryRangeKm, battFresh),
    etaText: chargeEtaText(snap, ready && fresh.charge),
    charging: ready && fresh.charge ? snap.charging === true : false,
  };
  model.charge.socBarStyle = 'width: ' + (model.charge.socVal || 0) + '%';
  // 电量分档：>=20% 绿色(high)，10%~19% 黄色(mid)，<10% 红色(low)
  model.charge.socLevel = model.charge.socVal === null || model.charge.socVal === undefined
    ? 'none'
    : (model.charge.socVal < 10 ? 'low' : (model.charge.socVal < 20 ? 'mid' : 'high'));

  // 环形仪表进度弧：12 点方向为 0%（conic-gradient 0deg 即 12 点），逆时针增长，一圈 = 100%
  // conic-gradient 角度本身是顺时针增长的，所以逆时针 X 度
  // 对应顺时针区间 [360-X, 360]（360 即 12 点方向）
  const socPct = model.charge.socVal !== null && model.charge.socVal !== undefined
    ? Math.max(0, Math.min(100, model.charge.socVal)) : 0;
  const gaugeDeg = Math.round(socPct / 100 * 360);
  const ccwStartDeg = 360 - gaugeDeg;
  // 已充电部分按分档取色，剩余部分保持白色
  const progressColor = model.charge.socLevel === 'low'
    ? '#FF5A4E' : (model.charge.socLevel === 'mid' ? '#FFD46E' : '#49BC7D');
  if (model.charge.socVal === null || model.charge.socVal === undefined) {
    model.charge.gaugeProgressStyle = '';
  } else {
    model.charge.gaugeProgressStyle = 'background: conic-gradient(from 0deg, '
      + 'transparent 0deg, transparent ' + ccwStartDeg + 'deg, '
      + progressColor + ' ' + ccwStartDeg + 'deg, ' + progressColor + ' 360deg);';
  }

  // 门状态（任一打开时叠加显示）
  const doorsFresh = ready && fresh.doors;
  const doors = [];
  let anyOpen = false;
  for (let i = 0; i < 6; i++) {
    const open = doorsFresh ? snap.doors[i] === true : false;
    if (open) anyOpen = true;
    doors.push({ name: DOOR_NAMES[i], open, unknown: !doorsFresh });
  }
  model.doors = { doors, anyOpen, unknown: !doorsFresh };

  // 胎压（bar，低于 2.7 告警）
  const tpmsFresh = ready && fresh.tpms;
  model.tpms = {
    values: ['FL', 'FR', 'RL', 'RR'].map((n, i) => ({
      name: n,
      text: fmtNum(snap.tpms ? snap.tpms[i] : null, 2, tpmsFresh),
      low: tpmsFresh && snap.tpms[i] !== null && snap.tpms[i] > 0 && snap.tpms[i] < 2.7,
    })),
  };

  // 温度
  model.climate = {
    insideText: fmtNum(snap.insideTemp, 1, ready && fresh.climate),
    outsideText: fmtNum(snap.outsideTemp, 1, ready && fresh.climate),
  };

  return model;
}

module.exports = { build, buildSpeedArcStyle, DOOR_NAMES, STALE_TEXT };
