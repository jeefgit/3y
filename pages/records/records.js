// 遥测记录页：行车 / 充电 / 停车历史（数据来自本地 TelemetryStore）
'use strict';

const { TelemetryStore } = require('../../core/telemetryStore');

const TABS = [
  { key: 'trip', label: '行车' },
  { key: 'charge', label: '充电' },
  { key: 'park', label: '停车' },
];

function pad(n) { return ('0' + n).slice(-2); }

function fmtDateTime(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return s + '秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + '分' + (s % 60) + '秒';
  const h = Math.floor(m / 60);
  return h + '小时' + (m % 60) + '分';
}

function fmtKm(v) {
  if (v === null || v === undefined || isNaN(v)) return '--';
  return Number(v) < 1 ? Math.round(Number(v) * 1000) + ' m' : Number(v).toFixed(1) + ' km';
}

function fmtKwh(v) {
  if (v === null || v === undefined || isNaN(v)) return '--';
  return Number(v).toFixed(2) + ' kWh';
}

function fmtPct(v) {
  if (v === null || v === undefined || isNaN(v)) return '--';
  return Math.round(Number(v)) + '%';
}

function fmtSpeed(v) {
  if (v === null || v === undefined || isNaN(v)) return '--';
  return Number(v).toFixed(0) + ' km/h';
}

function socRange(s) {
  if (s.startSoc === null || s.startSoc === undefined) return '--';
  return fmtPct(s.startSoc) + ' → ' + fmtPct(s.endSoc);
}

function rangeText(s) {
  if (s.startRangeKm === null || s.startRangeKm === undefined) return '--';
  return Math.round(s.startRangeKm) + ' → ' + Math.round(s.endRangeKm || 0) + ' km';
}

function locText(loc) {
  if (!loc) return '';
  if (loc.name) return loc.name;
  return Number(loc.lat).toFixed(5) + ', ' + Number(loc.lon).toFixed(5);
}

function buildItem(s) {
  if (s.type === 'trip') {
    return {
      id: s.id,
      title: fmtDateTime(s.startAt),
      sub: fmtKm(s.distanceKm) + ' · ' + fmtDur(s.durationMs) + ' · ' + socRange(s),
      value: fmtKwh(s.netEnergyKwh),
    };
  }
  if (s.type === 'charge') {
    return {
      id: s.id,
      title: fmtDateTime(s.startAt),
      sub: fmtDur(s.durationMs) + ' · 电量 +' + fmtPct(s.socAdded),
      value: fmtKwh(s.energyKwh),
    };
  }
  return {
    id: s.id,
    title: fmtDateTime(s.startAt),
    sub: fmtDur(s.durationMs) + ' · ' + locText(s.endLocation),
    value: '-' + fmtPct(s.socDrop),
  };
}

function buildDetail(s) {
  const rows = [];
  const common = [
    { k: '开始', v: fmtDateTime(s.startAt) },
    { k: '结束', v: fmtDateTime(s.endAt) },
    { k: '时长', v: fmtDur(s.durationMs) },
    { k: '电量', v: socRange(s) },
    { k: '续航', v: rangeText(s) },
  ];
  if (s.type === 'trip') {
    rows.push.apply(rows, common);
    rows.push({ k: '里程', v: fmtKm(s.distanceKm) });
    rows.push({ k: '最高车速', v: fmtSpeed(s.maxSpeedKmh) });
    rows.push({ k: '平均车速', v: fmtSpeed(s.avgSpeedKmh) });
    rows.push({ k: '驱动耗电', v: fmtKwh(s.energyKwh) });
    rows.push({ k: '动能回收', v: fmtKwh(s.regenKwh) });
    rows.push({ k: '平均电耗', v: s.energyPer100Km === null ? '--' : Number(s.energyPer100Km).toFixed(1) + ' kWh/100km' });
    rows.push({ k: '轨迹点', v: (s.track ? s.track.length : 0) + ' 个' });
  } else if (s.type === 'charge') {
    rows.push.apply(rows, common);
    rows.push({ k: '充电量', v: fmtKwh(s.energyKwh) + (s.estimated ? '（估算）' : '') });
    rows.push({ k: 'SOC 增加', v: '+' + fmtPct(s.socAdded) });
    rows.push({ k: '平均功率', v: Number(s.avgPowerKw || 0).toFixed(1) + ' kW' });
    rows.push({ k: '最高功率', v: Number(s.maxPowerKw || 0).toFixed(1) + ' kW' });
  } else {
    rows.push.apply(rows, common);
    rows.push({ k: '掉电', v: '-' + fmtPct(s.socDrop) });
    rows.push({ k: '起始锁车', v: s.lockedAtStart ? '是' : '否' });
    rows.push({ k: '期间解锁', v: s.unlockedDuring ? '是' : '否' });
  }
  const tags = { trip: '行车', charge: '充电', park: '停车' };
  return {
    title: fmtDateTime(s.startAt),
    tag: tags[s.type] || '',
    rows: rows,
    location: locText(s.endLocation) || locText(s.startLocation),
  };
}

function buildSummary(tab, stats) {
  if (!stats) return [];
  if (tab === 'trip') {
    return [
      { k: '行程', v: stats.trip.count + ' 次' },
      { k: '总里程', v: fmtKm(stats.trip.distanceKm) },
      { k: '总时长', v: fmtDur(stats.trip.durationMs) },
      { k: '总耗电', v: fmtKwh(stats.trip.energyKwh) },
    ];
  }
  if (tab === 'charge') {
    return [
      { k: '充电', v: stats.charge.count + ' 次' },
      { k: '总电量', v: fmtKwh(stats.charge.energyKwh) },
      { k: '总时长', v: fmtDur(stats.charge.durationMs) },
    ];
  }
  return [
    { k: '停车', v: stats.park.count + ' 次' },
    { k: '总时长', v: fmtDur(stats.park.durationMs) },
    { k: '累计掉电', v: fmtPct(stats.park.socDrop) },
  ];
}

Page({
  data: {
    vin: '',
    tab: 'trip',
    tabs: TABS.map(function (t) { return { key: t.key, label: t.label, count: 0 }; }),
    stats: null,
    summary: [],
    list: [],
    selectedId: '',
    detail: null,
    hint: '',
  },

  onLoad() {
    this._store = new TelemetryStore();
    this._raw = {};
  },

  onShow() {
    this.reload();
  },

  reload() {
    const vin = String(wx.getStorageSync('vin') || '').trim().toUpperCase();
    const tab = this.data.tab;
    const store = this._store;
    const stats = store.stats(vin);
    const raw = store.list(vin, tab);
    const map = {};
    const list = raw.map(function (s) {
      map[s.id] = s;
      return buildItem(s);
    });
    this._raw = map;

    let selectedId = this.data.selectedId;
    if (!map[selectedId]) selectedId = list.length ? list[0].id : '';
    const detail = selectedId ? buildDetail(map[selectedId]) : null;

    const tabs = TABS.map(function (t) {
      return { key: t.key, label: t.label, count: store.list(vin, t.key).length };
    });

    let hint = '';
    if (!vin) hint = '尚未选择车辆 VIN，请先在仪表页连接车辆';
    else if (list.length === 0) hint = '暂无记录。连接车辆后，行驶/充电/停车会自动记录到本地。';

    this.setData({
      vin: vin,
      tabs: tabs,
      stats: stats,
      summary: buildSummary(tab, stats),
      list: list,
      selectedId: selectedId,
      detail: detail,
      hint: hint,
    });
  },

  switchTab(e) {
    const key = e.currentTarget.dataset.key;
    if (!key || key === this.data.tab) return;
    this.setData({ tab: key, selectedId: '' });
    this.reload();
  },

  selectItem(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const raw = this._raw[id];
    this.setData({ selectedId: id, detail: raw ? buildDetail(raw) : null });
  },

  copyJson() {
    const vin = this.data.vin;
    const payload = {
      vin: vin,
      exportedAt: new Date().toISOString(),
      trips: this._store.list(vin, 'trip'),
      charges: this._store.list(vin, 'charge'),
      parks: this._store.list(vin, 'park'),
    };
    wx.setClipboardData({
      data: JSON.stringify(payload),
      success: function () { wx.showToast({ title: '已复制 JSON', icon: 'none' }); },
    });
  },

  clearAll() {
    const that = this;
    const vin = this.data.vin;
    wx.showModal({
      title: '清空记录',
      content: '将删除该车辆的全部行车/充电/停车记录，且不可恢复。',
      confirmText: '清空',
      confirmColor: '#FF453A',
      success: function (res) {
        if (!res.confirm) return;
        that._store.clear(vin);
        that.setData({ selectedId: '' });
        that.reload();
        wx.showToast({ title: '已清空', icon: 'none' });
      },
    });
  },

  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) wx.navigateBack();
    else wx.reLaunch({ url: '/pages/dashboard/dashboard' });
  },
});
