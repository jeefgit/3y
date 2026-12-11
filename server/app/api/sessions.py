"""会话查询与统计（行车 / 充电 / 停车）。"""
from __future__ import annotations

import time

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session as DbSession

from ..models import Session as SessionRow
from ..models import User
from ..telemetry.store import session_to_dict
from .deps import current_user, get_db

router = APIRouter(tags=["sessions"])


@router.get("/api/sessions")
def list_sessions(
    session_type: str | None = Query(default=None, alias="type"),
    vin: str | None = None,
    since: int | None = Query(default=None, description="开始时间下界，epoch ms"),
    until: int | None = Query(default=None, description="开始时间上界，epoch ms"),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    query = db.query(SessionRow).filter(SessionRow.user_id == user.id)
    if session_type:
        query = query.filter(SessionRow.type == session_type)
    if vin:
        query = query.filter(SessionRow.vin == vin)
    if since is not None:
        query = query.filter(SessionRow.start_at >= since)
    if until is not None:
        query = query.filter(SessionRow.start_at <= until)
    total = query.count()
    rows = (
        query.order_by(SessionRow.start_at.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    return {"total": total, "items": [session_to_dict(row) for row in rows]}


@router.get("/api/sessions/{session_id}")
def get_session(
    session_id: str,
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    row = db.get(SessionRow, session_id)
    if row is None or row.user_id != user.id:
        raise HTTPException(status_code=404, detail="记录不存在")
    return session_to_dict(row)


def _day_key(ms: int) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(ms / 1000))


@router.get("/api/stats")
def stats(
    days: int = Query(default=30, ge=1, le=365),
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    since = int((time.time() - days * 86400) * 1000)
    rows = (
        db.query(SessionRow)
        .filter(SessionRow.user_id == user.id, SessionRow.start_at >= since)
        .order_by(SessionRow.start_at.asc())
        .all()
    )

    by_type = {
        "trip": {"count": 0, "durationMs": 0, "distanceKm": 0.0, "energyKwh": 0.0},
        "charge": {"count": 0, "durationMs": 0, "energyKwh": 0.0, "socAdded": 0.0},
        "park": {"count": 0, "durationMs": 0, "socDrop": 0.0},
    }
    daily: dict[str, dict] = {}

    for row in rows:
        data = row.data or {}
        bucket = by_type.get(row.type)
        if bucket is None:
            continue
        bucket["count"] += 1
        bucket["durationMs"] += row.duration_ms or 0

        if row.type == "trip":
            bucket["distanceKm"] += float(data.get("distanceKm") or 0)
            bucket["energyKwh"] += float(data.get("netEnergyKwh") or 0)
        elif row.type == "charge":
            bucket["energyKwh"] += float(data.get("energyKwh") or 0)
            bucket["socAdded"] += float(data.get("socAdded") or 0)
        elif row.type == "park":
            bucket["socDrop"] += float(data.get("socDrop") or 0)

        day = daily.setdefault(_day_key(row.start_at), {
            "date": _day_key(row.start_at),
            "tripCount": 0,
            "distanceKm": 0.0,
            "driveMs": 0,
            "chargeCount": 0,
            "chargeKwh": 0.0,
        })
        if row.type == "trip":
            day["tripCount"] += 1
            day["distanceKm"] += float(data.get("distanceKm") or 0)
            day["driveMs"] += row.duration_ms or 0
        elif row.type == "charge":
            day["chargeCount"] += 1
            day["chargeKwh"] += float(data.get("energyKwh") or 0)

    def _round(bucket: dict) -> None:
        for key, value in list(bucket.items()):
            if isinstance(value, float):
                bucket[key] = round(value, 2)

    for bucket in by_type.values():
        _round(bucket)
    for day in daily.values():
        _round(day)

    return {
        "days": days,
        "totalSessions": len(rows),
        "byType": by_type,
        "daily": sorted(daily.values(), key=lambda item: item["date"]),
    }
