"""会话识别：把 Fleet Telemetry 字段流聚合成 行车 / 充电 / 停车 记录。

与 BLE 版本的区别：遥测是「变化才发」，字段可能长时间不更新，因此不再按字段
时效判定，而是用「最近一次遥测时间」判断车辆是否在线；后台每秒 tick 一次，
用最新快照做时间积分和退出迟滞。
"""
from __future__ import annotations

import math
from typing import Callable

from ..config import settings

ENTER_MS = {"trip": 2000, "charge": 3000, "park": 8000}
EXIT_MS = {
    "trip": settings.trip_exit_ms,
    "charge": settings.charge_exit_ms,
    "park": settings.park_exit_ms,
}
UNKNOWN_EXIT_MS = 30000
MAX_DT_MS = 5000
TRIP_MIN_MS = 10000
TRIP_MIN_KM = 0.01
PARK_MIN_MS = 60000
TRACK_MIN_MS = 30000
TRACK_MIN_M = 300
TRACK_MAX_POINTS = 400


def _num(v):
    try:
        if v is None or isinstance(v, bool):
            return None
        return float(v)
    except (TypeError, ValueError):
        return None


def _r(v, digits=2):
    if v is None:
        return None
    try:
        if not math.isfinite(v):
            return None
    except TypeError:
        return None
    return round(v, digits)


def _loc(snap: dict):
    lat = _num(snap.get("lat"))
    lon = _num(snap.get("lon"))
    if lat is None or lon is None:
        return None
    return {"lat": lat, "lon": lon, "name": snap.get("location_name") or ""}


def _haversine_m(a: dict | None, b: dict | None) -> float:
    if not a or not b:
        return 0.0
    r = 6371000.0
    rad = math.pi / 180.0
    dlat = (b["lat"] - a["lat"]) * rad
    dlon = (b["lon"] - a["lon"]) * rad
    s = (math.sin(dlat / 2) ** 2
         + math.cos(a["lat"] * rad) * math.cos(b["lat"] * rad) * math.sin(dlon / 2) ** 2)
    return 2 * r * math.asin(min(1.0, math.sqrt(s)))


class Detector:
    def __init__(self, vin: str, on_session: Callable[[dict], None]):
        self.vin = vin
        self._on_session = on_session
        self.mode: str | None = None
        self.session: dict | None = None
        self._desired: str | None = None
        self._desired_since = 0
        self._last_tick = 0
        self._snap: dict = {}

    # ── 主循环 ────────────────────────────────────────────────
    def tick(self, now: int, snap: dict, online: bool) -> None:
        self._snap = snap
        raw = self._classify(online, snap)
        if raw != self._desired:
            self._desired = raw
            self._desired_since = now
        stable = now - self._desired_since

        if self.mode != raw:
            if self.mode:
                delay = UNKNOWN_EXIT_MS if raw in ("unknown", "offline") else EXIT_MS.get(self.mode, 0)
            else:
                delay = ENTER_MS.get(raw, 0)
            if stable >= delay:
                if self.mode:
                    self._end(now, "disconnect" if raw == "offline" else "auto")
                if raw in ("trip", "charge", "park"):
                    self._begin(raw, now, snap)
                    self._desired = raw
                    self._desired_since = now

        if self.mode and (raw == self.mode or raw in ("unknown", "offline")):
            # 离线不积分，避免用旧值刷里程
            if online:
                self._accumulate(now, snap)
        self._last_tick = now

    # ── 判定 ──────────────────────────────────────────────────
    def _classify(self, online: bool, snap: dict) -> str:
        if not online:
            return "offline"
        speed = _num(snap.get("speed_kmh"))
        gear = snap.get("gear")
        if gear in ("D", "R") or (speed is not None and speed > 3):
            return "trip"
        if snap.get("charging") is True:
            return "charge"
        if speed is not None and speed <= 1 and gear in (None, "P", "N"):
            return "park"
        return "unknown"

    def _begin(self, type_: str, now: int, snap: dict) -> None:
        s = {
            "id": f"{self.vin}-{type_}-{now}",
            "vin": self.vin,
            "type": type_,
            "startAt": now,
            "endAt": None,
            "durationMs": 0,
            "samples": 0,
            "endedBy": "auto",
            "startSoc": _r(_num(snap.get("soc")), 0),
            "endSoc": _r(_num(snap.get("soc")), 0),
            "startRangeKm": _r(_num(snap.get("range_km")), 1),
            "endRangeKm": _r(_num(snap.get("range_km")), 1),
            "startLocation": _loc(snap),
            "endLocation": _loc(snap),
            "startOdometerKm": _r(_num(snap.get("odometer_km")), 2),
        }
        if type_ == "trip":
            s.update({"distanceKm": 0.0, "maxSpeedKmh": 0.0, "energyKwh": 0.0,
                      "regenKwh": 0.0, "movingMs": 0, "track": []})
        elif type_ == "charge":
            s.update({"energyKwh": 0.0, "maxPowerKw": 0.0, "powerSum": 0.0,
                      "powerSamples": 0, "socAdded": 0.0,
                      "energyCounterStart": _num(snap.get("charge_energy_kwh"))})
        elif type_ == "park":
            s.update({"socDrop": 0.0, "lockedAtStart": snap.get("locked") is True,
                      "unlockedDuring": False})
        self.session = s
        self.mode = type_
        self._last_tick = now

    def _accumulate(self, now: int, snap: dict) -> None:
        s = self.session
        if not s:
            return
        dt = max(0, min(now - self._last_tick, MAX_DT_MS))
        if dt <= 0:
            return
        s["samples"] += 1

        soc = _num(snap.get("soc"))
        if soc is not None:
            s["endSoc"] = _r(soc, 0)
        rng = _num(snap.get("range_km"))
        if rng is not None:
            s["endRangeKm"] = _r(rng, 1)
        loc = _loc(snap)
        if loc:
            s["endLocation"] = loc

        if s["type"] == "trip":
            speed = _num(snap.get("speed_kmh"))
            if speed is not None:
                v = max(0.0, speed)
                s["distanceKm"] += v * dt / 3_600_000.0
                s["maxSpeedKmh"] = max(s["maxSpeedKmh"], v)
                if v > 1:
                    s["movingMs"] += dt
            power = _num(snap.get("power_kw"))
            if power is not None:
                if power >= 0:
                    s["energyKwh"] += power * dt / 3_600_000.0
                else:
                    s["regenKwh"] += (-power) * dt / 3_600_000.0
            self._maybe_track(now, snap)
        elif s["type"] == "charge":
            power = _num(snap.get("charge_power_kw"))
            if power is not None and power > 0:
                s["energyKwh"] += power * dt / 3_600_000.0
                s["powerSum"] += power
                s["powerSamples"] += 1
                s["maxPowerKw"] = max(s["maxPowerKw"], power)
        elif s["type"] == "park":
            if snap.get("locked") is False:
                s["unlockedDuring"] = True

    def _maybe_track(self, now: int, snap: dict) -> None:
        s = self.session
        if not s:
            return
        loc = _loc(snap)
        if not loc:
            return
        track = s["track"]
        last = track[-1] if track else None
        if last and (now - last["t"]) < TRACK_MIN_MS and _haversine_m(last, loc) < TRACK_MIN_M:
            return
        track.append({
            "t": now,
            "lat": _r(loc["lat"], 6),
            "lon": _r(loc["lon"], 6),
            "speed": _r(_num(snap.get("speed_kmh")), 1),
            "soc": _r(_num(snap.get("soc")), 0),
        })
        if len(track) > TRACK_MAX_POINTS:
            del track[: len(track) - TRACK_MAX_POINTS]

    def _end(self, now: int, ended_by: str) -> None:
        s = self.session
        if not s:
            self.mode = None
            return
        snap = self._snap
        s["durationMs"] = max(0, now - s["startAt"])
        s["endAt"] = now
        s["endedBy"] = ended_by or "auto"

        if _num(snap.get("soc")) is not None:
            s["endSoc"] = _r(_num(snap.get("soc")), 0)
        if _num(snap.get("range_km")) is not None:
            s["endRangeKm"] = _r(_num(snap.get("range_km")), 1)
        loc = _loc(snap)
        if loc:
            s["endLocation"] = loc
        s["endOdometerKm"] = _r(_num(snap.get("odometer_km")), 2)
        if s.get("startOdometerKm") is not None and s.get("endOdometerKm") is not None:
            s["odometerDeltaKm"] = _r(s["endOdometerKm"] - s["startOdometerKm"], 2)

        discard = False
        if s["type"] == "trip":
            s["distanceKm"] = _r(s["distanceKm"])
            s["energyKwh"] = _r(s["energyKwh"])
            s["regenKwh"] = _r(s["regenKwh"])
            s["netEnergyKwh"] = _r((s["energyKwh"] or 0) - (s["regenKwh"] or 0))
            s["maxSpeedKmh"] = _r(s["maxSpeedKmh"], 1)
            hours = s["durationMs"] / 3_600_000.0
            s["avgSpeedKmh"] = _r(s["distanceKm"] / hours, 1) if hours > 0 else 0
            s["movingAvgSpeedKmh"] = (
                _r(s["distanceKm"] / (s["movingMs"] / 3_600_000.0), 1) if s["movingMs"] > 0 else 0
            )
            if s["distanceKm"] and s["distanceKm"] > 0:
                s["energyPer100Km"] = _r(s["netEnergyKwh"] / s["distanceKm"] * 100, 1)
            else:
                s["energyPer100Km"] = None
            discard = s["durationMs"] < TRIP_MIN_MS and (s["distanceKm"] or 0) < TRIP_MIN_KM
        elif s["type"] == "charge":
            counter_start = s.pop("energyCounterStart", None)
            counter_end = _num(snap.get("charge_energy_kwh"))
            counter_delta = None
            if counter_start is not None and counter_end is not None and counter_end >= counter_start:
                counter_delta = counter_end - counter_start
            integrated = s["energyKwh"]
            if counter_delta is not None and counter_delta > 0:
                s["energyKwh"] = _r(counter_delta, 2)
                s["estimated"] = False
            else:
                s["energyKwh"] = _r(integrated, 2)
                s["estimated"] = not (integrated > 0)
            s["maxPowerKw"] = _r(s["maxPowerKw"], 1)
            s["avgPowerKw"] = _r(s["powerSum"] / s["powerSamples"], 1) if s["powerSamples"] else 0
            s.pop("powerSum", None)
            s.pop("powerSamples", None)
            if s["startSoc"] is not None and s["endSoc"] is not None:
                s["socAdded"] = max(0, s["endSoc"] - s["startSoc"])
            if not (s["energyKwh"] > 0) and s["socAdded"] > 0:
                # 功率/计数器都缺失时，按 75kWh 电池估算
                s["energyKwh"] = _r(s["socAdded"] / 100.0 * 75, 2)
                s["estimated"] = True
        elif s["type"] == "park":
            if s["startSoc"] is not None and s["endSoc"] is not None:
                s["socDrop"] = max(0, s["startSoc"] - s["endSoc"])
            discard = s["durationMs"] < PARK_MIN_MS

        self.session = None
        self.mode = None
        if not discard:
            self._on_session(s)

    # ── 给 API 的实时摘要 ─────────────────────────────────────
    def active(self, now: int) -> dict | None:
        s = self.session
        if not s:
            return None
        return {
            "type": s["type"],
            "startAt": s["startAt"],
            "durationMs": max(0, now - s["startAt"]),
            "distanceKm": _r(s.get("distanceKm"), 2) if s["type"] == "trip" else None,
            "soc": s.get("endSoc"),
            "chargePowerKw": _num(self._snap.get("charge_power_kw")) if s["type"] == "charge" else None,
        }
