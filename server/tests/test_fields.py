from __future__ import annotations

from app.telemetry.fields import decode_payload, extract_updates


def test_numeric_and_units():
    payload = {
        "data": [
            {"key": "VehicleSpeed", "value": {"floatValue": 60}},
            {"key": "Odometer", "value": {"floatValue": 100}},
            {"key": "EstBatteryRange", "value": {"floatValue": 200}},
            {"key": "Soc", "value": {"floatValue": 66.6}},
        ]
    }
    updates = extract_updates(payload)
    assert updates["speed_kmh"] == 96.56064
    assert updates["odometer_km"] == 160.9344
    assert updates["range_km"] == 321.8688
    assert updates["soc"] == 66.6


def test_gear_and_charge_state():
    payload = {
        "data": [
            {"key": "Gear", "value": {"shiftStateValue": "ShiftStateD"}},
            {"key": "DetailedChargeState", "value": {"detailedChargeStateValue": "DetailedChargeStateCharging"}},
        ]
    }
    updates = extract_updates(payload)
    assert updates["gear"] == "D"
    assert updates["charging"] is True
    assert updates["charge_state"] == "DetailedChargeStateCharging"


def test_charge_state_complete_is_not_charging():
    updates = extract_updates({
        "data": [{"key": "DetailedChargeState", "value": {"detailedChargeStateValue": "DetailedChargeStateComplete"}}]
    })
    assert updates["charging"] is False
    assert updates["charge_state"] == "DetailedChargeStateComplete"


def test_location_and_locked():
    updates = extract_updates({
        "data": [
            {"key": "Location", "value": {"locationValue": {"latitude": 31.23, "longitude": 121.47}}},
            {"key": "Locked", "value": {"booleanValue": True}},
        ]
    })
    assert updates["lat"] == 31.23
    assert updates["lon"] == 121.47
    assert updates["locked"] is True


def test_pack_power_derived():
    updates = extract_updates({
        "data": [
            {"key": "PackVoltage", "value": {"floatValue": 400}},
            {"key": "PackCurrent", "value": {"floatValue": 25}},
        ]
    })
    assert updates["power_kw"] == 10.0


def test_ac_power_derived_when_no_direct_power():
    updates = extract_updates({
        "data": [
            {"key": "ChargerVoltage", "value": {"floatValue": 230}},
            {"key": "ChargeAmps", "value": {"floatValue": 16}},
            {"key": "ChargerPhases", "value": {"floatValue": 3}},
        ]
    })
    assert updates["charge_power_kw"] == 11.04


def test_numeric_field_key_fallback():
    updates = extract_updates({
        "data": [{"key": 4, "value": {"floatValue": 10}}]
    })
    assert abs(updates["speed_kmh"] - 16.09344) < 1e-9


def test_charge_energy_counters_take_max():
    payload = {
        "data": [
            {"key": "ACChargingEnergyIn", "value": {"floatValue": 5}},
            {"key": "DCChargingEnergyIn", "value": {"floatValue": 8}},
        ]
    }
    assert extract_updates(payload)["charge_energy_kwh"] == 8.0


def test_decode_payload_bytes():
    assert decode_payload(b'{"data": []}') == {"data": []}
