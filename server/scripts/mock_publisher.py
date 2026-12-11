"""端到端演示：登录 → 回放一段模拟遥测 → 查看会话与统计。

前提：后端已用 DEV_MODE=true 启动（默认就是），且无需 Tesla 账号。

用法（在 server/ 下）：
    py scripts/mock_publisher.py
    py scripts/mock_publisher.py --scenario trip --vin TESTVIN0000000001
    py scripts/mock_publisher.py --base-url http://127.0.0.1:8000 --scenario all
"""
from __future__ import annotations

import argparse
import math
import sys
import time

import httpx


def num(key: str, value: float) -> dict:
    return {"key": key, "value": {"floatValue": round(value, 4)}}


def gear(value: str) -> dict:
    return {"key": "Gear", "value": {"shiftStateValue": value}}


def charge_state(value: str) -> dict:
    return {"key": "DetailedChargeState", "value": {"detailedChargeStateValue": value}}


def location(lat: float, lon: float) -> dict:
    return {"key": "Location", "value": {"locationValue": {"latitude": lat, "longitude": lon}}}


class Builder:
    def __init__(self, odometer: float = 12345.6, soc: float = 80.0, lat: float = 31.2304, lon: float = 121.4737):
        self.odometer = odometer
        self.soc = soc
        self.lat = lat
        self.lon = lon
        self.frames: list[dict] = []
        self.cursor = 0
        self.charge_energy = 0.0

    # ── 基础帧 ────────────────────────────────────────────────
    def _frame(self, speed: float, gear_value: str, charging: bool, power_kw: float) -> dict:
        data = [
            num("VehicleSpeed", speed),
            gear(gear_value),
            num("Soc", self.soc),
            num("EstBatteryRange", self.soc * 4.2),
            num("Odometer", self.odometer),
            location(self.lat, self.lon),
            charge_state("DetailedChargeStateCharging" if charging else "DetailedChargeStateDisconnected"),
            num("ACChargingPower", power_kw if charging else 0),
            num("ChargeLimitSoc", 90),
            num("InsideTemp", 22),
        ]
        if charging:
            data.append(num("ACChargingEnergyIn", self.charge_energy))
            data.append(num("ChargerVoltage", 230))
            data.append(num("ChargeAmps", 16))
        else:
            data.append(num("PackVoltage", 390))
            data.append(num("PackCurrent", power_kw * 1000 / 390))
        data.append({"key": "Locked", "value": {"booleanValue": gear_value == "P"}})
        return {"at": self.cursor, "data": data}

    def _append(self, speed: float, gear_value: str, charging: bool, power_kw: float) -> None:
        self.frames.append(self._frame(speed, gear_value, charging, power_kw))

    # ── 场景片段 ──────────────────────────────────────────────
    def park(self, seconds: float, step: int = 5) -> None:
        end = self.cursor + int(seconds)
        while self.cursor <= end:
            self._append(0, "P", False, 0)
            self.cursor += step
        self.cursor = end

    def drive(self, seconds: float) -> None:
        start = self.cursor
        for i in range(int(seconds) + 1):
            t = start + i
            self.cursor = t
            speed = 35 + 18 * math.sin(i / 9.0)
            self.soc = max(0.0, self.soc - speed / 3600.0 / 6.0)
            self.odometer += speed / 3600.0
            self.lat += speed / 3600.0 / 111.0
            self.lon += speed / 3600.0 / 95.0
            self._append(speed, "D", False, speed * 0.28 + 4)
        self.cursor = start + int(seconds)

    def charge(self, seconds: float, power_kw: float = 11.0, step: int = 2) -> None:
        start = self.cursor
        end = start + int(seconds)
        while self.cursor <= end:
            elapsed = self.cursor - start
            self.soc = min(100.0, self.soc + power_kw * step / 3600.0 / 75.0 * 100)
            self.charge_energy += power_kw * step / 3600.0
            self._append(0, "P", True, power_kw)
            self.cursor += step
        self.cursor = end


def scenario(name: str) -> Builder:
    b = Builder()
    if name == "trip":
        b.park(30)
        b.drive(180)
        b.park(40)
    elif name == "charge":
        b.soc = 55
        b.park(20)
        b.charge(300)
        b.park(90)
    elif name == "park":
        b.park(300)
        b.drive(40)
    else:  # all
        b.park(120)
        b.drive(180)
        b.park(30)
        b.charge(300)
        b.park(150)
        b.drive(30)
    return b


def main() -> int:
    parser = argparse.ArgumentParser(description="Replay mock Tesla Fleet Telemetry frames")
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--vin", default="TESTVIN0000000001")
    parser.add_argument("--scenario", choices=["trip", "charge", "park", "all"], default="all")
    parser.add_argument("--token", default="", help="existing miniapp token; auto dev login when empty")
    args = parser.parse_args()

    base = args.base_url.rstrip("/")
    with httpx.Client(base_url=base, timeout=120) as client:
        try:
            client.get("/health").raise_for_status()
        except httpx.HTTPError as exc:
            print(f"backend not reachable: {base} ({exc})", file=sys.stderr)
            return 1

        token = args.token
        if not token:
            resp = client.post("/api/auth/wx", json={"code": "mock", "nickname": "模拟用户"})
            resp.raise_for_status()
            token = resp.json()["token"]

        headers = {"Authorization": f"Bearer {token}"}
        builder = scenario(args.scenario)
        now = int(time.time() * 1000)
        total = builder.frames[-1]["at"] * 1000 + 5000
        offset = now - total

        frames = [
            {"at": frame["at"] * 1000 + offset, "data": frame["data"]}
            for frame in builder.frames
        ]
        resp = client.post(
            "/api/dev/simulate",
            json={"vin": args.vin, "frames": frames},
            headers=headers,
        )
        resp.raise_for_status()
        print(f"Replayed {len(frames)} frames, VIN={args.vin}, scenario={args.scenario}")

        sessions = client.get("/api/sessions", params={"limit": 20}, headers=headers).json()
        print(f"\nSessions ({sessions['total']}):")
        for item in sessions["items"]:
            extra = ""
            if item["type"] == "trip":
                extra = f" {item.get('distanceKm')} km, {item.get('netEnergyKwh')} kWh"
            elif item["type"] == "charge":
                extra = f" {item.get('energyKwh')} kWh, +{item.get('socAdded')}%"
            elif item["type"] == "park":
                extra = f" soc drop {item.get('socDrop')}%"
            minutes = round(item["durationMs"] / 60000, 1)
            print(f"  - {item['type']:<6} {minutes:>5} min{extra}  ({item['endedBy']})")

        stats = client.get("/api/stats", headers=headers).json()
        print("\nStats:")
        for kind, value in stats["byType"].items():
            print(f"  - {kind:<6} {value}")

        live = client.get("/api/live", headers=headers).json()
        items = live.get("items") or []
        if items:
            data = items[-1].get("data") or {}
            print(f"\nLive: online={data.get('online')} soc={data.get('soc')} "
                  f"speed={data.get('speed_kmh')} gear={data.get('gear')}")
        print(f"\nLogin token (for debugging): {token[:24]}...")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
