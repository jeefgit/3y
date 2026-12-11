"""实时状态查询与开发用遥测注入。"""
from __future__ import annotations

import time

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from ..config import settings
from ..models import User, Vehicle
from ..security import verify_token
from ..telemetry.hub import hub
from .deps import current_user, get_db, owned_vehicle

router = APIRouter(tags=["telemetry"])


@router.get("/api/live")
def live(
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    vins = [
        row.vin
        for row in db.query(Vehicle.vin).filter(Vehicle.user_id == user.id).all()
    ]
    if not vins:
        return {"items": []}
    return {"items": hub.all_live(vins), "serverTime": int(time.time() * 1000)}


@router.get("/api/live/{vin}")
def live_one(
    vin: str,
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    owned_vehicle(db, user, vin)
    state = hub.live_state(vin)
    if state is None:
        return {"vin": vin, "data": None}
    return state


# ── 开发 / 联调用 ─────────────────────────────────────────────

class DevTelemetryBody(BaseModel):
    vin: str
    data: list[dict] | None = None
    payload: dict | None = None
    at: int | None = None
    tick: bool = True


class DevFrame(BaseModel):
    at: int
    data: list[dict]


class DevSimulateBody(BaseModel):
    vin: str
    frames: list[DevFrame]
    reset: bool = True


def _dev_user(db: DbSession) -> User:
    user = db.query(User).filter(User.wx_openid == "dev-user").first()
    if user is None:
        user = User(wx_openid="dev-user", nickname="开发测试")
        db.add(user)
        db.commit()
        db.refresh(user)
    return user


def _dev_vehicle(db: DbSession, user: User, vin: str) -> Vehicle:
    vin = vin.strip().upper()
    vehicle = (
        db.query(Vehicle)
        .filter(Vehicle.user_id == user.id, Vehicle.vin == vin)
        .first()
    )
    if vehicle is None:
        vehicle = Vehicle(user_id=user.id, vin=vin, display_name=f"测试车 {vin[-4:]}")
        db.add(vehicle)
        db.commit()
        db.refresh(vehicle)
    return vehicle


def _require_dev() -> None:
    if not settings.dev_mode:
        raise HTTPException(status_code=404, detail="Not found")


@router.post("/api/dev/telemetry")
def dev_telemetry(
    body: DevTelemetryBody,
    authorization: str | None = Header(default=None),
    db: DbSession = Depends(get_db),
):
    """把一条 protojson Payload 注入 Hub，用于没有 Tesla 账号时联调。

    示例 body:
    {"vin":"TESTVIN0000000001","data":[{"key":"VehicleSpeed","value":{"floatValue":30}}]}
    """
    _require_dev()
    user: User | None = None
    if authorization and authorization.lower().startswith("bearer "):
        payload = verify_token(authorization[7:].strip())
        if payload and payload.get("typ") == "access":
            user = db.get(User, int(payload.get("uid") or 0))
    if user is None:
        user = _dev_user(db)
    _dev_vehicle(db, user, body.vin)
    payload = body.payload or {"data": body.data or []}
    at = body.at or int(time.time() * 1000)
    hub.ingest(body.vin.strip().upper(), payload, at)
    if body.tick:
        hub.tick(at)
    return {"ok": True, "at": at, "state": hub.live_state(body.vin.strip().upper())}


@router.post("/api/dev/simulate")
def dev_simulate(
    body: DevSimulateBody,
    authorization: str | None = Header(default=None),
    db: DbSession = Depends(get_db),
):
    """一次性回放一串带时间戳的遥测帧，用于端到端演示（不会与后台 tick 竞争）。"""
    _require_dev()
    user: User | None = None
    if authorization and authorization.lower().startswith("bearer "):
        payload = verify_token(authorization[7:].strip())
        if payload and payload.get("typ") == "access":
            user = db.get(User, int(payload.get("uid") or 0))
    if user is None:
        user = _dev_user(db)
    vin = body.vin.strip().upper()
    _dev_vehicle(db, user, vin)

    if body.reset:
        from ..models import LiveState
        from ..models import Session as SessionRow

        db.query(SessionRow).filter(SessionRow.vin == vin).delete(synchronize_session=False)
        db.query(LiveState).filter(LiveState.vin == vin).delete(synchronize_session=False)
        db.commit()

    hub.reset(vin)
    for frame in sorted(body.frames, key=lambda item: item.at):
        hub.ingest(vin, {"data": frame.data}, frame.at)
        hub.tick(frame.at)
    return {"ok": True, "frames": len(body.frames), "state": hub.live_state(vin)}


@router.post("/api/dev/telemetry/reset")
def dev_reset(vin: str | None = None):
    _require_dev()
    if vin:
        hub.reset(vin)
    else:
        hub.reset()
    return {"ok": True}


@router.get("/api/dev/vehicles")
def dev_vehicles(db: DbSession = Depends(get_db)):
    _require_dev()
    user = _dev_user(db)
    rows = db.query(Vehicle).filter(Vehicle.user_id == user.id).all()
    return {"items": [{"vin": row.vin, "displayName": row.display_name} for row in rows]}
