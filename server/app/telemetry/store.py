"""持久化：实时状态与已结束会话。

Detector 只负责内存中的状态机，落库统一走这里，方便测试与替换存储。
"""
from __future__ import annotations

import logging
from typing import Any

from sqlalchemy.orm import Session as DbSession

from ..db import SessionLocal
from ..models import LiveState, Session, Vehicle, now_ms

log = logging.getLogger("telemetry.store")

_META_KEYS = {"id", "vin", "type", "startAt", "endAt", "durationMs", "endedBy"}


def vehicle_for_vin(db: DbSession, vin: str) -> Vehicle | None:
    return db.query(Vehicle).filter(Vehicle.vin == vin).order_by(Vehicle.id).first()


def save_session(vin: str, data: dict) -> bool:
    """Detector 结束时回调。同一会话 id 幂等写入。"""
    session_id = data.get("id")
    if not session_id:
        return False
    with SessionLocal() as db:
        if db.get(Session, session_id) is not None:
            return False
        vehicle = vehicle_for_vin(db, vin)
        if vehicle is None:
            log.warning("丢弃会话 %s：VIN %s 未绑定", session_id, vin)
            return False
        row = Session(
            id=session_id,
            user_id=vehicle.user_id,
            vehicle_id=vehicle.id,
            vin=vin,
            type=str(data.get("type") or "trip"),
            start_at=int(data.get("startAt") or 0),
            end_at=int(data.get("endAt") or 0),
            duration_ms=int(data.get("durationMs") or 0),
            ended_by=str(data.get("endedBy") or "auto"),
            data=data,
        )
        db.add(row)
        vehicle.last_seen_at = int(data.get("endAt") or now_ms())
        db.commit()
    return True


def upsert_live(vin: str, data: dict, updated_at: int | None = None) -> None:
    updated_at = int(updated_at or now_ms())
    with SessionLocal() as db:
        row = db.get(LiveState, vin)
        if row is None:
            row = LiveState(vin=vin)
            db.add(row)
        row.data = data
        row.updated_at = updated_at
        vehicle = vehicle_for_vin(db, vin)
        if vehicle is not None and updated_at > (vehicle.last_seen_at or 0):
            vehicle.last_seen_at = updated_at
        db.commit()


def get_live(vin: str) -> dict | None:
    with SessionLocal() as db:
        row = db.get(LiveState, vin)
        if row is None:
            return None
        return {"vin": row.vin, "updatedAt": row.updated_at, "data": row.data or {}}


def get_live_all(vins: list[str] | None = None) -> dict[str, dict]:
    with SessionLocal() as db:
        query = db.query(LiveState)
        if vins:
            query = query.filter(LiveState.vin.in_(vins))
        return {
            row.vin: {"vin": row.vin, "updatedAt": row.updated_at, "data": row.data or {}}
            for row in query.all()
        }


def session_to_dict(row: Session) -> dict:
    data: dict[str, Any] = dict(row.data or {})
    data.update({
        "id": row.id,
        "vin": row.vin,
        "type": row.type,
        "startAt": row.start_at,
        "endAt": row.end_at,
        "durationMs": row.duration_ms,
        "endedBy": row.ended_by,
    })
    return data
