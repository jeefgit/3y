# Tesla Vehicle Command 车辆数据字段手册

> 基于官方仓库 [teslamotors/vehicle-command](https://github.com/teslamotors/vehicle-command) 的 `pkg/protocol/protobuf/vehicle.proto`  
> 用于 BLE / 互联网协议解析参考（ESP32、自研工具等）

---

## 1. 外层 VehicleData

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| charge_state | 3 | ChargeState | 充电状态 |
| climate_state | 4 | ClimateState | 空调 / 气候 |
| drive_state | 5 | DriveState | 驾驶状态 |
| location_state | 8 | LocationState | 位置 |
| closures_state | 9 | ClosuresState | 车门 / 开闭件 |
| charge_schedule_state | 15 | ChargeScheduleState | 充电计划 |
| preconditioning_schedule_state | 16 | PreconditioningScheduleState | 预热 / 预冷计划 |
| tire_pressure_state | 19 | TirePressureState | 胎压 |
| media_state | 20 | MediaState | 媒体基础状态 |
| media_detail_state | 21 | MediaDetailState | 媒体详细信息 |
| software_update_state | 23 | SoftwareUpdateState | 软件更新 |
| parental_controls_state | 24 | ParentalControlsState | 家长控制 |

对应 `tesla-control` 命令：

```bash
tesla-control state charge
tesla-control state climate
tesla-control state drive
tesla-control state location
tesla-control state closures
tesla-control state charge-schedule
tesla-control state precondition-schedule
tesla-control state tire-pressure
tesla-control state media
tesla-control state media-detail
tesla-control state software-update
tesla-control state parental-controls
```

---

## 2. DriveState（驾驶）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| shift_state | 1 | ShiftState | 档位 |
| speed | 102 | uint32 | 车速 |
| power | 103 | int32 | 功率（可正可负） |
| timestamp | 4 | google.protobuf.Timestamp | 时间戳 |
| odometer_in_hundredths_of_a_mile | 105 | int32 | 里程（百分之一英里） |
| speed_float | 106 | float | 车速（浮点） |
| active_route_destination | 7 | string | 导航目的地 |
| active_route_minutes_to_arrival | 8 | float | 预计到达分钟 |
| active_route_miles_to_arrival | 9 | float | 剩余英里 |
| active_route_traffic_minutes_delay | 10 | float | 路况延迟分钟 |
| active_route_energy_at_arrival | 11 | float | 到达预计电量 |
| active_route_coordinates | 12 | LatLong | 导航坐标 |
| last_route_update | 14 | uint32 | 路线更新 |
| last_traffic_update | 15 | google.protobuf.Timestamp | 路况更新时间 |

### ShiftState 枚举

| 值 | 含义 |
|----|------|
| 1 | Invalid |
| 2 | P |
| 3 | R |
| 4 | N |
| 5 | D |
| 6 | SNA |

---

## 3. ChargeState（充电）

### 3.1 主要字段

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| charging_state | 1 | ChargingState | 充电状态 |
| fast_charger_type | 2 | ChargerType | 快充类型 |
| fast_charger_brand | 3 | ChargerBrand | 快充品牌 |
| charge_limit_soc | 104 | int32 | 充电限值 % |
| charge_limit_soc_std | 105 | int32 | 标准限值 |
| charge_limit_soc_min | 106 | int32 | 最小限值 |
| charge_limit_soc_max | 107 | int32 | 最大限值 |
| max_range_charge_counter | 109 | int32 | 满充计数 |
| fast_charger_present | 110 | bool | 是否检测到快充 |
| battery_range | 111 | float | 续航 |
| est_battery_range | 112 | float | 预估续航 |
| ideal_battery_range | 113 | float | 理想续航 |
| battery_level | 114 | int32 | SOC % |
| usable_battery_level | 115 | int32 | 可用 SOC % |
| charge_energy_added | 116 | float | 已充入电量 kWh |
| charge_miles_added_rated | 117 | float | 已增加里程（额定） |
| charge_miles_added_ideal | 118 | float | 已增加里程（理想） |
| charger_voltage | 119 | int32 | 电压 V |
| charger_pilot_current | 120 | int32 | Pilot 电流 A |
| charger_actual_current | 121 | int32 | 实际电流 A |
| charger_power | 122 | int32 | 功率 kW |
| minutes_to_full_charge | 123 | int32 | 充满剩余分钟 |
| minutes_to_charge_limit | 142 | int32 | 到限值剩余分钟 |
| trip_charging | 125 | bool | 行程充电 |
| charge_rate_mph | 126 | int32 | 充电速度 |
| charge_port_door_open | 127 | bool | 充电口是否打开 |
| conn_charge_cable | 28 | CableType | 线缆类型 |
| scheduled_charging_start_time | 129 | uint64 | 预约充电开始时间 |
| scheduled_charging_pending | 130 | bool | 预约充电待执行 |
| scheduled_departure_time | 31 | google.protobuf.Timestamp | 预约出发时间 |
| user_charge_enable_request | 132 | bool | 用户请求充电 |
| charge_enable_request | 133 | bool | 是否允许充电 |
| charger_phases | 134 | int32 | 相数 |
| charge_port_latch | 35 | ChargePortLatchState | 充电口锁状态 |
| charge_port_cold_weather_mode | 136 | bool | 冷气候模式 |
| charge_current_request | 137 | int32 | 请求电流 A |
| charge_current_request_max | 138 | int32 | 最大请求电流 A |
| managed_charging_active | 139 | bool | 托管充电是否激活 |
| managed_charging_user_canceled | 140 | bool | 用户取消托管充电 |
| managed_charging_start_time | 141 | uint64 | 托管充电开始时间 |
| charging_amps | 149 | int32 | 当前设定充电电流 A |
| scheduled_charging_mode | 148 | ScheduledChargingMode | 预约充电模式 |
| scheduled_charging_start_time_minutes | 150 | uint32 | 预约开始（分钟） |
| scheduled_departure_time_minutes | 151 | uint32 | 预约出发（分钟） |
| preconditioning_enabled | 152 | bool | 是否启用预热 |
| charge_port_color | 155 | ChargePortColor_E | 充电口灯颜色 |
| charge_rate_mph_float | 156 | float | 充电速度（浮点） |
| charge_limit_reason | 157 | ChargeLimitReason | 限值原因 |
| managed_charging_state | 158 | ManagedChargingState | 托管充电状态 |
| charge_cable_unlatched | 159 | bool | 充电线未锁止 |

### 3.2 ChargingState 枚举

| 值 | 含义 |
|----|------|
| 1 | Unknown |
| 2 | Disconnected |
| 3 | NoPower |
| 4 | Starting |
| 5 | Charging |
| 6 | Complete |
| 7 | Stopped |
| 8 | Calibrating |

### 3.3 CableType 枚举

| 值 | 含义 |
|----|------|
| 1 | SNA |
| 2 | IEC |
| 3 | SAE |
| 4 | GB_AC |
| 5 | GB_DC |

### 3.4 ChargerType 枚举

| 值 | 含义 |
|----|------|
| 1 | SNA |
| 2 | Supercharger |
| 3 | Chademo |
| 4 | Gb |
| 5 | ACSingleWireCAN |
| 6 | Combo |
| 7 | MCSingleWireCAN |
| 8 | Other |
| 9 | Tesla |

---

## 4. ClimateState（空调 / 气候）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| inside_temp_celsius | 101 | float | 车内温度 ℃ |
| outside_temp_celsius | 102 | float | 车外温度 ℃ |
| driver_temp_setting | 103 | float | 主驾设定温度 |
| passenger_temp_setting | 104 | float | 副驾设定温度 |
| left_temp_direction | 105 | int32 | 左侧风向 |
| right_temp_direction | 106 | int32 | 右侧风向 |
| is_front_defroster_on | 107 | bool | 前除霜 |
| is_rear_defroster_on | 108 | bool | 后除霜 |
| fan_status | 109 | int32 | 风扇档位 |
| is_climate_on | 110 | bool | 空调是否开启 |
| min_avail_temp_celsius | 111 | float | 最低可设温度 |
| max_avail_temp_celsius | 112 | float | 最高可设温度 |
| seat_heater_left | 113 | int32 | 主驾座椅加热 |
| seat_heater_right | 114 | int32 | 副驾座椅加热 |
| seat_heater_rear_left | 115 | int32 | 后排左座椅加热 |
| seat_heater_rear_right | 116 | int32 | 后排右座椅加热 |
| seat_heater_rear_center | 117 | int32 | 后排中座椅加热 |
| seat_heater_rear_right_back | 118 | int32 | 后排右靠背加热 |
| seat_heater_rear_left_back | 119 | int32 | 后排左靠背加热 |
| seat_heater_third_row_right | 120 | int32 | 三排右座椅加热 |
| seat_heater_third_row_left | 121 | int32 | 三排左座椅加热 |
| battery_heater | 122 | bool | 电池加热 |
| battery_heater_no_power | 123 | bool | 电池加热无电力 |
| steering_wheel_heater | 124 | bool | 方向盘加热 |
| wiper_blade_heater | 126 | bool | 雨刷加热 |
| side_mirror_heaters | 127 | bool | 后视镜加热 |
| is_preconditioning | 128 | bool | 是否预热 / 预冷中 |
| remote_heater_control_enabled | 129 | bool | 远程加热控制 |
| climate_keeper_mode | 30 | ClimateKeeperMode | 气候保持模式 |

### ClimateKeeperMode

| 值 | 含义 |
|----|------|
| 1 | Unknown |
| 2 | Off |
| 3 | On |
| 4 | Dog |
| 5 | Party |

---

## 5. LocationState（位置）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| latitude | 101 | float | 纬度 |
| longitude | 102 | float | 经度 |
| heading | 103 | uint32 | 航向 |
| gps_as_of | 104 | uint64 | GPS 时间 |
| native_location_supported | 105 | bool | 是否支持原生坐标 |
| native_latitude | 106 | float | 原生纬度 |
| native_longitude | 107 | float | 原生经度 |
| native_type | 8 | GPSCoordinateType | 坐标系类型 |
| corrected_latitude | 109 | float | 修正纬度（中国） |
| corrected_longitude | 110 | float | 修正经度（中国） |
| timestamp | 11 | google.protobuf.Timestamp | 时间戳 |
| homelink_nearby | 112 | bool | Homelink 附近 |
| location_name | 113 | string | 位置名称 |
| geo_latitude | 114 | float | 原始 GPS 纬度 |
| geo_longitude | 115 | float | 原始 GPS 经度 |
| geo_heading | 116 | float | 原始航向 |
| geo_elevation | 117 | float | 海拔 |
| geo_accuracy | 118 | float | 精度 |
| estimated_gps_valid | 119 | bool | 估算 GPS 是否有效 |
| estimated_to_raw_distance | 120 | float | 估算与原始坐标距离（米） |

### GPSCoordinateType

| 值 | 含义 |
|----|------|
| 1 | GCJ（中国） |
| 2 | WGS（国际） |

---

## 6. ClosuresState（车门 / 开闭件）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| door_open_driver_front | 101 | bool | 主驾门 |
| door_open_driver_rear | 102 | bool | 主驾后门 |
| door_open_passenger_front | 103 | bool | 副驾门 |
| door_open_passenger_rear | 104 | bool | 副驾后门 |
| door_open_trunk_front | 105 | bool | 前备箱 |
| door_open_trunk_rear | 106 | bool | 后备箱 |
| window_open_driver_front | 107 | bool | 主驾车窗 |
| window_open_passenger_front | 108 | bool | 副驾车窗 |
| window_open_driver_rear | 109 | bool | 后排左窗 |
| window_open_passenger_rear | 110 | bool | 后排右窗 |
| sun_roof_state | 11 | SunRoofState | 天窗状态 |
| sun_roof_percent_open | 112 | int32 | 天窗开度 % |
| locked | 113 | bool | 是否锁车 |

### SunRoofState

| 值 | 含义 |
|----|------|
| 1 | Unknown |
| 2 | Calibrating |
| 3 | Closed |
| 4 | Open |
| 5 | Moving |
| 6 | Vent |

---

## 7. TirePressureState（胎压）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| timestamp | 1 | google.protobuf.Timestamp | 时间戳 |
| tpms_pressure_fl | 2 | float | 左前胎压 |
| tpms_pressure_fr | 3 | float | 右前胎压 |
| tpms_pressure_rl | 4 | float | 左后胎压 |
| tpms_pressure_rr | 5 | float | 右后胎压 |
| tpms_last_seen_pressure_time_fl | 6 | google.protobuf.Timestamp | 左前上次有效时间 |
| tpms_last_seen_pressure_time_fr | 7 | google.protobuf.Timestamp | 右前上次有效时间 |
| tpms_last_seen_pressure_time_rl | 8 | google.protobuf.Timestamp | 左后上次有效时间 |
| tpms_last_seen_pressure_time_rr | 9 | google.protobuf.Timestamp | 右后上次有效时间 |
| tpms_hard_warning_fl | 10 | bool | 左前硬警告 |
| tpms_hard_warning_fr | 11 | bool | 右前硬警告 |
| tpms_hard_warning_rl | 12 | bool | 左后硬警告 |
| tpms_hard_warning_rr | 13 | bool | 右后硬警告 |
| tpms_soft_warning_fl | 14 | bool | 左前软警告 |
| tpms_soft_warning_fr | 15 | bool | 右前软警告 |
| tpms_soft_warning_rl | 16 | bool | 左后软警告 |
| tpms_soft_warning_rr | 17 | bool | 右后软警告 |
| tpms_rcp_front_value | 18 | float | 前轮推荐胎压 |
| tpms_rcp_rear_value | 19 | float | 后轮推荐胎压 |

---

## 8. MediaState / MediaDetailState

### MediaState

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| timestamp | 1 | google.protobuf.Timestamp | 时间戳 |
| remote_control_enabled | 2 | bool | 是否支持远程控制 |
| now_playing_artist | 3 | string | 当前艺术家 |
| now_playing_title | 4 | string | 当前曲目 |
| audio_volume | 5 | float | 音量 |
| audio_volume_increment | 6 | float | 音量步进 |
| audio_volume_max | 7 | float | 最大音量 |
| now_playing_source | 8 | MediaSourceType | 音源类型 |
| media_playback_status | 9 | MediaPlaybackStatus | 播放状态 |

### MediaDetailState

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| timestamp | 1 | google.protobuf.Timestamp | 时间戳 |
| now_playing_duration | 2 | int32 | 总时长 |
| now_playing_elapsed | 3 | int32 | 已播放时长 |
| now_playing_source_string | 4 | string | 音源描述 |
| now_playing_album | 5 | string | 专辑 |
| now_playing_station | 6 | string | 电台名 |
| a2dp_source_name | 7 | string | A2DP 设备名 |

### MediaPlaybackStatus

| 值 | 含义 |
|----|------|
| 0 | Stopped |
| 1 | Playing |
| 2 | Paused |

---

## 9. SoftwareUpdateState（软件更新）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| status | 1 | SoftwareUpdateStatus | 更新状态 |
| scheduled_time_ms | 102 | uint64 | 计划时间 ms |
| warning_time_remaining_ms | 103 | uint64 | 剩余警告时间 ms |
| expected_duration_sec | 104 | uint32 | 预计耗时秒 |
| download_perc | 105 | uint32 | 下载进度 % |
| install_perc | 106 | uint32 | 安装进度 % |
| version | 107 | string | 版本号 |
| timestamp | 108 | google.protobuf.Timestamp | 时间戳 |

### SoftwareUpdateStatus

| 值 | 含义 |
|----|------|
| 1 | Unknown |
| 2 | Installing |
| 3 | Scheduled |
| 4 | Available |
| 5 | DownloadingWifiWait |
| 6 | Downloading |

---

## 10. ChargeScheduleState / PreconditioningScheduleState

### ChargeScheduleState

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| charge_schedules | 1 | repeated ChargeSchedule | 充电计划列表 |
| charge_schedule_window | 2 | ChargeSchedule | 当前窗口计划 |
| charge_buffer | 3 | int32 | 缓冲 |
| max_num_charge_schedules | 4 | uint32 | 最大计划数 |
| next_schedule | 5 | bool | 是否有下一个计划 |
| show_schedule_complete_state | 6 | bool | 是否显示完成状态 |
| timestamp | 2000 | google.protobuf.Timestamp | 时间戳 |

### PreconditioningScheduleState

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| precondition_schedules | 1 | repeated PreconditionSchedule | 预热计划列表 |
| preconditioning_schedule_window | 2 | PreconditionSchedule | 当前窗口计划 |
| max_num_precondition_schedules | 3 | uint32 | 最大计划数 |
| next_schedule | 4 | bool | 是否有下一个计划 |
| timestamp | 2000 | google.protobuf.Timestamp | 时间戳 |

---

## 11. ParentalControlsState（家长控制）

| 字段 | 编号 | 类型 | 说明 |
|------|------|------|------|
| timestamp | 1 | google.protobuf.Timestamp | 时间戳 |
| parental_controls_active | 2 | bool | 是否激活 |
| parental_controls_pin_set | 3 | bool | 是否已设置 PIN |
| parental_controls_settings | 4 | ParentalControlsSettings | 详细设置 |

---

## 12. 常用基础类型

| 类型 | 说明 |
|------|------|
| `bool` | 布尔 |
| `int32` / `sint32` | 有符号 32 位整数 |
| `uint32` / `uint64` | 无符号整数 |
| `float` | 单精度浮点 |
| `string` | 字符串 |
| `bytes` | 字节数组 |
| `google.protobuf.Timestamp` | `{ int64 seconds; int32 nanos; }` |
| `LatLong` | `{ float latitude = 1; float longitude = 2; }` |
| `oneof optional_xxx` | 可选字段，有值时才编码出现 |

---

## 13. ESP32 / 自研解析建议（高频字段）

| 用途 | 消息 | 字段 | 编号 | 类型 |
|------|------|------|------|------|
| 车速 | DriveState | speed | 102 | uint32 |
| 车速（更精确） | DriveState | speed_float | 106 | float |
| 档位 | DriveState | shift_state | 1 | ShiftState |
| 功率 | DriveState | power | 103 | int32 |
| 电量 SOC | ChargeState | battery_level | 114 | int32 |
| 充电状态 | ChargeState | charging_state | 1 | ChargingState |
| 充电功率 | ChargeState | charger_power | 122 | int32 |
| 充电限值 | ChargeState | charge_limit_soc | 104 | int32 |
| 是否锁车 | ClosuresState | locked | 113 | bool |
| 纬度 | LocationState | latitude | 101 | float |
| 经度 | LocationState | longitude | 102 | float |
| 原生纬度 | LocationState | native_latitude | 106 | float |
| 原生经度 | LocationState | native_longitude | 107 | float |
| 车内温度 | ClimateState | inside_temp_celsius | 101 | float |
| 空调开关 | ClimateState | is_climate_on | 110 | bool |

---

## 14. 相关命令与额外状态

### body-controller-state（不唤醒车机也可读）

即使 Infotainment 睡眠，也可通过 BLE 获取部分状态：

- 车辆锁定状态
- 睡眠状态（Asleep / Awake）
- 用户是否在车内（User Presence）
- 部分开闭件状态（视深度睡眠情况而定）

```bash
tesla-control -ble body-controller-state
```

### 官方仓库

- 协议说明：`pkg/protocol/protocol.md`
- 字段定义：`pkg/protocol/protobuf/vehicle.proto`
- 状态获取实现：`pkg/vehicle/state.go`

---

*文档整理自 teslamotors/vehicle-command，便于 BLE 自研与 ESP32 解析参考。*
