"""Fleet API 客户端（读取数据 + 通过 vehicle-command 代理下发签名配置）。"""
from __future__ import annotations

import logging
import time
from pathlib import Path

import httpx

from ..config import settings

log = logging.getLogger("tesla.fleet")


class TeslaAPIError(RuntimeError):
    def __init__(self, status: int, body: str):
        super().__init__(f"Fleet API {status}: {body[:400]}")
        self.status = status
        self.body = body


class FleetClient:
    def __init__(self, access_token: str, region: str | None = None, proxy: bool = False):
        self.token = access_token
        self.region = (region or settings.tesla_region).lower()
        base = settings.tesla_base_url
        # 签名类请求（配置遥测、唤醒、命令）必须走 vehicle-command proxy
        self.base = settings.tesla_proxy_url if proxy else base
        self.proxy = proxy

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}

    def _verify(self):
        if not self.proxy:
            return True
        if settings.tesla_proxy_ca:
            return settings.tesla_proxy_ca
        return settings.tesla_proxy_verify_ssl

    def _request(self, method: str, path: str, **kwargs) -> dict:
        url = self.base.rstrip("/") + path
        try:
            with httpx.Client(timeout=30, verify=self._verify()) as client:
                resp = client.request(method, url, headers=self._headers(), **kwargs)
        except httpx.HTTPError as exc:
            raise TeslaAPIError(0, f"网络错误: {exc}") from exc
        if resp.status_code >= 400:
            raise TeslaAPIError(resp.status_code, resp.text)
        if not resp.content:
            return {}
        return resp.json()

    # ── 读取 ────────────────────────────────────────────────────
    def list_vehicles(self) -> list[dict]:
        body = self._request("GET", "/api/1/vehicles")
        return body.get("response", []) or []

    def vehicle_data(self, vin: str) -> dict:
        body = self._request("GET", f"/api/1/vehicles/{vin}/vehicle_data")
        return body.get("response", {}) or {}

    def telemetry_config(self, vin: str) -> dict:
        body = self._request("GET", f"/api/1/vehicles/{vin}/fleet_telemetry_config")
        return body.get("response", {}) or {}

    # ── 签名类（代理）───────────────────────────────────────────
    def configure_telemetry(self, vin: str, config: dict) -> dict:
        body = self._request(
            "POST",
            "/api/1/vehicles/fleet_telemetry_config",
            json={"vins": [vin], "config": config},
        )
        return body.get("response", body)

    def wake_up(self, vin: str) -> dict:
        body = self._request("POST", f"/api/1/vehicles/{vin}/wake_up")
        return body.get("response", body)


def telemetry_ca() -> str:
    """优先读取证书链文件；否则用 TELEMETRY_CA（支持 \\n 转义）。"""
    if settings.telemetry_ca_file:
        try:
            return Path(settings.telemetry_ca_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            log.error("读取 TELEMETRY_CA_FILE 失败: %s", exc)
    return settings.telemetry_ca.strip()


def default_telemetry_config(fields: dict | None = None) -> dict:
    """下发给车辆的遥测字段。频率按「变化才发」原则设置。"""
    return {
        "hostname": settings.telemetry_hostname,
        "port": settings.telemetry_port,
        "ca": telemetry_ca(),
        "exp": int(time.time()) + settings.telemetry_exp_days * 86400,
        "fields": fields or {
            "VehicleSpeed": {"interval_seconds": 1},
            "Gear": {"interval_seconds": 1},
            "Soc": {"interval_seconds": 10},
            "EstBatteryRange": {"interval_seconds": 30},
            "Odometer": {"interval_seconds": 30},
            "Location": {"interval_seconds": 10},
            "DetailedChargeState": {"interval_seconds": 1},
            "ACChargingPower": {"interval_seconds": 1},
            "DCChargingPower": {"interval_seconds": 1},
            "ACChargingEnergyIn": {"interval_seconds": 30},
            "DCChargingEnergyIn": {"interval_seconds": 30},
            "ChargeLimitSoc": {"interval_seconds": 60},
            "PackVoltage": {"interval_seconds": 5},
            "PackCurrent": {"interval_seconds": 5},
            "InsideTemp": {"interval_seconds": 60},
            "OutsideTemp": {"interval_seconds": 60},
            "Locked": {"interval_seconds": 1},
            "DoorState": {"interval_seconds": 1},
        },
    }
