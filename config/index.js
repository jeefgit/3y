// 全局配置：协议常量 + 与 TeslaBleBackend BackendConfig.h 对齐的默认参数
'use strict';

const UUID = {
  SERVICE: '00000211-b2d1-43f0-9b88-960cebf8b91e',
  WRITE: '00000212-b2d1-43f0-9b88-960cebf8b91e',
  NOTIFY: '00000213-b2d1-43f0-9b88-960cebf8b91e',
};

// 与 ESP32 端 BackendConfig.h 对齐
const CFG = {
  VIN: '', // 默认留空，由用户在页面填写或 storage 覆盖
  // 手动指定的广播名（留空则只用 VIN 推导名）。真车若广播的是车机自定义名称，
  // 填这里可以让界面把它标成“VIN 匹配”；不填也能在设备列表里手动选择。
  BLE_NAME: '',
  DATA_STALE_MS: 3000,
  SCAN_SECONDS: 1,
  RECONNECT_INTERVAL_MS: 3000,
  CONNECT_TIMEOUT_MS: 10000,
  MTU_TARGET: 515, // setBLEMTU 目标值（512 payload + 3B ATT 头）
  MTU_STEP: 20, // setBLEMTU 失败时逐档下调的步长
  MTU_MIN: 23, // ATT 最小 MTU（载荷 20B）
  MTU_FALLBACK: 185, // setBLEMTU/getBLEMTU 都不可用时按 iOS 常见自动协商值兜底（载荷 182B）
  // 加密握手
  HANDSHAKE_RETRY_MS: 2000,
  HANDSHAKE_MAX_RETRY: 3,
  HANDSHAKE_RETRY_LONG_MS: 15000,
  // 数据轮询
  DRIVE_POLL_INTERVAL_MS: 300,
  AUX_POLL_INTERVAL_MS: 30000, // 辅助数据（续航/温度/胎压等）每 30s 整批重新抓取
  AUX_STAGGER_MS: 7500, // 批次内每组按 7.5s 摊开（charge / tire / climate+location 三组）
  AUX_DATA_STALE_MS: 126000,
  POLL_RESPONSE_TIMEOUT_MS: 700,
  POLL_RESPONSE_TIMEOUT_MAX_MS: 6000, // 慢链路自适应上限（连续超时/高 RTT 时放宽）
  POLL_RETRY_MS: 500,
  // 配钥
  PAIR_ON_DENIED: true,
  PAIR_RETRY_MS: 8000,
  PAIR_MAX_SENDS: 3,
  PAIR_TAP_WINDOW_MS: 30000, // 界面贴卡倒计时（车端 ~30s 刷卡窗口）
  PAIR_WAIT_TIMEOUT_MS: 90000, // 实际等待/重发窗口（对齐 BackendConfig，给中控确认留时间）
  PAIR_ROLE: 2,
  PAIR_FORM_FACTOR: 9,
  COMMAND_TTL_S: 60,
  MAX_FRAME: 2048,
};

// 53B SimPayload（TeslaPayload.h）
const SIM_PAYLOAD_LEN = 53;

module.exports = { UUID, CFG, SIM_PAYLOAD_LEN };
