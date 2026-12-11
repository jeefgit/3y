"""Fleet Telemetry 字段映射：官方 Payload(JSON/protobuf) → 统一车辆快照字段。

官方 fleet-telemetry 服务配置 `transmit_decoded_records: true` 后，Redis 里发布的是
protojson 编码的 Payload：
{"data":[{"key":"VehicleSpeed","value":{"floatValue":30}}, ...],"vin":"...","createdAt":"..."}
"""
from __future__ import annotations

import json
from typing import Any

MILES_TO_KM = 1.609344

# 数值型字段名 → (快照字段, 变换)
_NUMERIC_FIELDS = {
    "VehicleSpeed": ("speed_kmh", lambda v: v * MILES_TO_KM),
    "Soc": ("soc", float),
    "BatteryLevel": ("soc", float),  # 仅兜底，优先 Soc
    "EstBatteryRange": ("range_km", lambda v: v * MILES_TO_KM),
    "RatedRange": ("range_km", lambda v: v * MILES_TO_KM),
    "IdealBatteryRange": ("range_km", lambda v: v * MILES_TO_KM),
    "Odometer": ("odometer_km", lambda v: v * MILES_TO_KM),
    "ACChargingPower": ("charge_power_kw", float),
    "DCChargingPower": ("charge_power_kw", float),
    "ACChargingEnergyIn": ("charge_energy_kwh", float),
    "DCChargingEnergyIn": ("charge_energy_kwh", float),
    "ChargeLimitSoc": ("charge_limit_soc", float),
    "ChargeAmps": ("charge_amps", float),
    "ChargerVoltage": ("charger_voltage", float),
    "ChargerPhases": ("charger_phases", float),
    "PackVoltage": ("pack_voltage", float),
    "PackCurrent": ("pack_current", float),
    "InsideTemp": ("inside_temp_c", float),
    "OutsideTemp": ("outside_temp_c", float),
    "TimeToFullCharge": ("time_to_full_min", float),
    "ChargeRateMilePerHour": ("charge_rate_kmh", lambda v: v * MILES_TO_KM),
    "TpmsPressureFl": ("tpms_fl", float),
    "TpmsPressureFr": ("tpms_fr", float),
    "TpmsPressureRl": ("tpms_rl", float),
    "TpmsPressureRr": ("tpms_rr", float),
}

_GEAR = {
    "ShiftStateP": "P", "ShiftStateR": "R", "ShiftStateN": "N", "ShiftStateD": "D",
    "ShiftStateSNA": "?", "ShiftStateInvalid": "?", "ShiftStateUnknown": "?",
    2: "P", 3: "R", 4: "N", 5: "D", 6: "?", 1: "?", 0: "?",
    "P": "P", "R": "R", "N": "N", "D": "D",
}

_CHARGING = {
    "DetailedChargeStateCharging": True,
    "DetailedChargeStateStarting": True,
    "ChargeStateCharging": True,
    "ChargeStateStarting": True,
    "DetailedChargeStateComplete": False,
    "DetailedChargeStateStopped": False,
    "DetailedChargeStateDisconnected": False,
    "DetailedChargeStateNoPower": False,
    "ChargeStateComplete": False,
    "ChargeStateStopped": False,
    "ChargeStateDisconnected": False,
    "ChargeStateNoPower": False,
    4: True, 3: True, 5: False, 6: False, 1: False, 2: False, 0: False,
}

# protobuf 字段号兜底（未启用 protojson 名称时）
_FIELD_NUMBERS = {
    4: "VehicleSpeed", 5: "Odometer", 8: "Soc", 10: "Gear", 21: "Location",
    34: "DCChargingEnergyIn", 35: "DCChargingPower", 36: "ACChargingEnergyIn",
    37: "ACChargingPower", 38: "ChargeLimitSoc", 40: "EstBatteryRange",
    41: "IdealBatteryRange", 49: "ChargeAmps", 51: "ChargerPhases",
    58: "DoorState", 59: "Locked", 85: "InsideTemp", 86: "OutsideTemp",
    179: "DetailedChargeState", 184: "ChargerVoltage",
}

_DOOR_ORDER = ["driverFront", "passengerFront", "driverRear", "passengerRear", "trunkFront", "trunkRear"]


def _unwrap(value: Any) -> Any:
    """从 protojson 的 Value 联合体里取出实际值。"""
    if not isinstance(value, dict):
        return value
    for key in ("floatValue", "doubleValue", "intValue", "longValue", "stringValue", "booleanValue"):
        if key in value:
            return value[key]
    if "locationValue" in value:
        return value["locationValue"]
    if "shiftStateValue" in value:
        return value["shiftStateValue"]
    if "detailedChargeStateValue" in value:
        return value["detailedChargeStateValue"]
    if "chargingValue" in value:
        return value["chargingValue"]
    if "doorValue" in value:
        return value["doorValue"]
    return None


def _num(v: Any) -> float | None:
    try:
        if v is None or isinstance(v, bool):
            return None
        return float(v)
    except (TypeError, ValueError):
        return None


def _key_name(datum: dict) -> str | None:
    key = datum.get("key")
    if isinstance(key, str) and not key.isdigit():
        return key
    try:
        return _FIELD_NUMBERS.get(int(key))
    except (TypeError, ValueError):
        return None


def extract_updates(payload: dict) -> dict:
    """Payload → 快照增量。只返回本次出现的字段。"""
    updates: dict = {}
    data = payload.get("data") or payload.get("Data") or []
    if not isinstance(data, list):
        return updates
    for datum in data:
        if not isinstance(datum, dict):
            continue
        name = _key_name(datum)
        if not name:
            continue
        raw = _unwrap(datum.get("value") or datum.get("Value"))
        if name in _NUMERIC_FIELDS:
            field, transform = _NUMERIC_FIELDS[name]
            n = _num(raw)
            if n is None:
                continue
            # 充电功率字段取两者较大值，避免 AC/DC 同时出现时相加
            if field == "charge_power_kw" and field in updates:
                updates[field] = max(updates[field], transform(n))
            elif field == "charge_energy_kwh":
                # 两个累计计数器取较大值
                updates[field] = max(updates.get(field, 0.0), transform(n))
            elif field == "range_km" and field in updates:
                continue
            else:
                updates[field] = transform(n)
        elif name == "Gear":
            gear = _GEAR.get(raw) if not isinstance(raw, (int, float)) else _GEAR.get(int(raw))
            if gear:
                updates["gear"] = gear
        elif name in ("DetailedChargeState", "ChargeState"):
            state = raw
            if isinstance(state, (int, float)):
                state = int(state)
            charging = _CHARGING.get(state)
            if charging is not None:
                updates["charging"] = charging
                updates["charge_state"] = str(state)
        elif name == "Location":
            if isinstance(raw, dict):
                lat = _num(raw.get("latitude"))
                lon = _num(raw.get("longitude"))
                if lat is not None and lon is not None:
                    updates["lat"] = lat
                    updates["lon"] = lon
            elif isinstance(raw, str):
                # "(37.4 N, 122.1 W)" 形式
                try:
                    text = raw.strip("()").replace(",", " ")
                    parts = text.split()
                    lat = float(parts[0]) * (-1 if parts[1].upper().startswith("S") else 1)
                    lon = float(parts[2]) * (-1 if parts[3].upper().startswith("W") else 1)
                    updates["lat"] = lat
                    updates["lon"] = lon
                except (ValueError, IndexError):
                    pass
        elif name == "Locked":
            if isinstance(raw, bool):
                updates["locked"] = raw
        elif name == "DoorState":
            if isinstance(raw, dict):
                updates["doors"] = [bool(raw.get(k, False)) for k in _DOOR_ORDER]

    if "pack_voltage" in updates and "pack_current" in updates:
        updates["power_kw"] = updates["pack_voltage"] * updates["pack_current"] / 1000.0
    if "charge_power_kw" not in updates and "charger_voltage" in updates and "charge_amps" in updates:
        phases = updates.get("charger_phases") or 1
        updates["charge_power_kw"] = updates["charger_voltage"] * updates["charge_amps"] * phases / 1000.0
    return updates


def decode_payload(raw: bytes | str) -> dict:
    """Redis 消息 → dict。当前支持 decoded JSON；protobuf 需在部署时打开 decoded 模式。"""
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="ignore")
    raw = raw.strip()
    if not raw:
        return {}
    return json.loads(raw)
