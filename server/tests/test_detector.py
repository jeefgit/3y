from __future__ import annotations

from app.telemetry.detector import Detector

VIN = "TESTVIN0000000001"

PARK = {
    "speed_kmh": 0,
    "gear": "P",
    "soc": 80,
    "range_km": 300,
    "odometer_km": 10000,
    "lat": 31.23,
    "lon": 121.47,
    "power_kw": 0,
    "locked": True,
}


class Recorder:
    def __init__(self) -> None:
        self.sessions: list[dict] = []

    def __call__(self, data: dict) -> None:
        self.sessions.append(data)


def drive(t: int, speed: float = 50, soc: float = 80.0) -> dict:
    return {
        "speed_kmh": speed,
        "gear": "D",
        "soc": soc,
        "range_km": 300,
        "odometer_km": 10000 + (t / 1000.0) * (speed / 3600.0),
        "lat": 31.23 + t / 10_000_000,
        "lon": 121.47,
        "power_kw": 15,
        "locked": True,
    }


def start_trip(det: Detector) -> None:
    """把状态机推进到行车中（t=16000）。"""
    det.tick(0, PARK, True)
    det.tick(9000, PARK, True)
    assert det.mode == "park"
    det.tick(10_000, drive(10_000), True)
    assert det.mode == "park"
    det.tick(16_000, drive(16_000), True)
    assert det.mode == "trip"


def test_trip_lifecycle_records_distance_and_speed():
    recorder = Recorder()
    det = Detector(VIN, recorder)
    start_trip(det)

    for t in range(17_000, 30_001, 1000):
        det.tick(t, drive(t), True)

    # 停车，15 秒迟滞后结束行程
    det.tick(31_000, {**PARK, "soc": 78}, True)
    for t in range(32_000, 47_001, 1000):
        det.tick(t, {**PARK, "soc": 78}, True)

    assert len(recorder.sessions) == 1
    trip = recorder.sessions[0]
    assert trip["type"] == "trip"
    assert trip["endedBy"] == "auto"
    assert trip["durationMs"] == 30_000
    assert trip["distanceKm"] > 0.15
    assert trip["maxSpeedKmh"] == 50
    assert trip["startSoc"] == 80
    assert trip["endSoc"] == 78
    assert trip["track"]


def test_short_park_is_discarded():
    recorder = Recorder()
    det = Detector(VIN, recorder)
    det.tick(0, PARK, True)
    det.tick(9000, PARK, True)
    assert det.mode == "park"
    det.tick(20_000, drive(20_000), True)
    det.tick(26_000, drive(26_000), True)  # 停车仅 11 秒，被丢弃
    # 结束行程
    det.tick(50_000, PARK, True)
    for t in range(51_000, 66_001, 1000):
        det.tick(t, PARK, True)

    types = [s["type"] for s in recorder.sessions]
    assert "park" not in types
    assert types.count("trip") == 1


def test_charge_uses_energy_counter():
    recorder = Recorder()
    det = Detector(VIN, recorder)

    charging = {
        "speed_kmh": 0,
        "gear": "P",
        "soc": 50,
        "lat": 31.23,
        "lon": 121.47,
        "charging": True,
        "charge_power_kw": 11,
        "charge_energy_kwh": 10.0,
    }
    det.tick(0, charging, True)
    det.tick(4000, charging, True)
    assert det.mode == "charge"

    for t in range(5000, 21_001, 1000):
        det.tick(t, {
            **charging,
            "soc": 50 + (t - 4000) / 1000 * 0.2,
            "charge_energy_kwh": 10 + (t - 4000) / 1000 * 0.1,
        }, True)

    stopped = {**charging, "charging": False, "charge_power_kw": 0, "soc": 53.4, "charge_energy_kwh": 12.0}
    det.tick(21_000, stopped, True)
    for t in range(22_000, 81_001, 1000):
        det.tick(t, stopped, True)

    assert len(recorder.sessions) == 1
    charge = recorder.sessions[0]
    assert charge["type"] == "charge"
    assert charge["energyKwh"] == 2.0
    assert charge["estimated"] is False
    assert charge["socAdded"] == 3.0
    assert charge["maxPowerKw"] == 11


def test_offline_ends_session_as_disconnect():
    recorder = Recorder()
    det = Detector(VIN, recorder)
    start_trip(det)

    for t in range(17_000, 30_001, 1000):
        det.tick(t, drive(t), True)
    # 断线：30 秒后结束，endedBy=disconnect
    for t in range(31_000, 70_001, 1000):
        det.tick(t, drive(t), False)

    assert len(recorder.sessions) == 1
    assert recorder.sessions[0]["type"] == "trip"
    assert recorder.sessions[0]["endedBy"] == "disconnect"
    assert det.mode is None


def test_park_lifecycle_saved_when_long_enough():
    recorder = Recorder()
    det = Detector(VIN, recorder)
    det.tick(0, PARK, True)
    det.tick(9000, PARK, True)
    assert det.mode == "park"

    for t in range(10_000, 80_001, 1000):
        det.tick(t, {**PARK, "soc": 79}, True)

    # 起步，5 秒迟滞后结束停车
    det.tick(81_000, drive(81_000, soc=79), True)
    for t in range(82_000, 87_001, 1000):
        det.tick(t, drive(t, soc=79), True)

    assert len(recorder.sessions) == 1
    park = recorder.sessions[0]
    assert park["type"] == "park"
    assert park["durationMs"] == 77_000
    assert park["socDrop"] == 1
