"""车辆管理：同步车辆列表、下发遥测配置、查询配置与唤醒。"""
from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session as DbSession

from ..models import User, Vehicle
from ..telemetry.hub import hub
from ..tesla.fleet import TeslaAPIError, default_telemetry_config
from ..tesla.service import client_for
from .deps import current_user, get_db, owned_vehicle

log = logging.getLogger("api.vehicles")
router = APIRouter(prefix="/api/vehicles", tags=["vehicles"])


def sync_vehicles(db: DbSession, user_id: int) -> list[Vehicle]:
    """从 Fleet API 拉取车辆列表并 upsert 到本地。"""
    client = client_for(db, user_id)
    remote = client.list_vehicles()
    result: list[Vehicle] = []
    for raw in remote:
        vin = str(raw.get("vin") or "").strip().upper()
        if not vin:
            continue
        vehicle = (
            db.query(Vehicle)
            .filter(Vehicle.user_id == user_id, Vehicle.vin == vin)
            .first()
        )
        if vehicle is None:
            vehicle = Vehicle(user_id=user_id, vin=vin)
            db.add(vehicle)
        vehicle.display_name = str(raw.get("display_name") or raw.get("displayName") or vehicle.display_name or vin)
        vehicle.model = str(raw.get("model") or vehicle.model or "")
        result.append(vehicle)
    db.commit()
    for vehicle in result:
        db.refresh(vehicle)
    return result


def _vehicle_payload(vehicle: Vehicle) -> dict:
    live = hub.live_state(vehicle.vin) or {}
    data = live.get("data") or {}
    return {
        "id": vehicle.id,
        "vin": vehicle.vin,
        "displayName": vehicle.display_name or vehicle.vin,
        "model": vehicle.model,
        "telemetrySynced": bool(vehicle.telemetry_synced),
        "telemetryConfig": vehicle.telemetry_config or {},
        "lastSeenAt": vehicle.last_seen_at,
        "online": bool(data.get("online")),
        "snapshot": data,
        "active": live.get("active"),
    }


@router.post("/sync")
def sync(
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    try:
        vehicles = sync_vehicles(db, user.id)
    except TeslaAPIError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"items": [_vehicle_payload(v) for v in vehicles]}


@router.get("")
def list_vehicles(
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    vehicles = (
        db.query(Vehicle)
        .filter(Vehicle.user_id == user.id)
        .order_by(Vehicle.id.asc())
        .all()
    )
    return {"items": [_vehicle_payload(v) for v in vehicles]}


class ConfigureBody(BaseModel):
    config: dict | None = Field(default=None, description="覆盖默认遥测字段/频率")
    wake: bool = True


@router.post("/{vin}/telemetry/configure")
def configure_telemetry(
    vin: str,
    body: ConfigureBody | None = None,
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    vehicle = owned_vehicle(db, user, vin)
    body = body or ConfigureBody()

    config = default_telemetry_config()
    if body.config:
        # fields 做浅合并，其余键直接覆盖
        fields = dict(config.get("fields") or {})
        fields.update(body.config.get("fields") or {})
        config.update({k: v for k, v in body.config.items() if k != "fields"})
        config["fields"] = fields

    if not config.get("hostname") or not config.get("ca"):
        raise HTTPException(
            status_code=400,
            detail="未配置 TELEMETRY_HOSTNAME / TELEMETRY_CA，无法下发遥测配置",
        )

    client = client_for(db, user.id, proxy=True)

    def _configure() -> dict:
        return client.configure_telemetry(vin, config)

    try:
        result = _configure()
    except TeslaAPIError as exc:
        # 车辆休眠时先唤醒再重试一次
        if body.wake and (
            exc.status in (408, 503, 0)
            or "offline" in str(exc).lower()
            or "asleep" in str(exc).lower()
        ):
            try:
                client.wake_up(vin)
                result = _configure()
            except TeslaAPIError as retry_exc:
                raise HTTPException(status_code=502, detail=str(retry_exc)) from retry_exc
        else:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    vehicle.telemetry_config = config
    vehicle.telemetry_synced = 1
    db.commit()
    return {"response": result, "config": config}


@router.get("/{vin}/telemetry/config")
def get_telemetry_config(
    vin: str,
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    vehicle = owned_vehicle(db, user, vin)
    remote: dict | None = None
    error: str | None = None
    try:
        remote = client_for(db, user.id).telemetry_config(vin)
    except (TeslaAPIError, LookupError) as exc:
        error = str(exc)
    return {
        "vin": vin,
        "local": vehicle.telemetry_config or {},
        "remote": remote,
        "error": error,
        "synced": bool(remote and remote.get("synced")),
    }


@router.post("/{vin}/wake")
def wake(
    vin: str,
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    owned_vehicle(db, user, vin)
    try:
        return {"response": client_for(db, user.id).wake_up(vin)}
    except (TeslaAPIError, LookupError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
