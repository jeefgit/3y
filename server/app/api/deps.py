"""FastAPI 依赖：数据库会话与小程序登录态。"""
from __future__ import annotations

from typing import Generator

from fastapi import Depends, Header, HTTPException
from sqlalchemy.orm import Session as DbSession

from ..db import SessionLocal
from ..models import User
from ..security import verify_token


def get_db() -> Generator[DbSession, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def current_user(
    authorization: str | None = Header(default=None),
    db: DbSession = Depends(get_db),
) -> User:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="缺少登录凭证")
    payload = verify_token(authorization[7:].strip())
    if not payload or payload.get("typ") != "access":
        raise HTTPException(status_code=401, detail="登录已过期，请重新登录")
    user = db.get(User, int(payload.get("uid") or 0))
    if user is None:
        raise HTTPException(status_code=401, detail="用户不存在")
    return user


def owned_vehicle(db: DbSession, user: User, vin: str):
    from ..models import Vehicle

    vehicle = (
        db.query(Vehicle)
        .filter(Vehicle.user_id == user.id, Vehicle.vin == vin)
        .first()
    )
    if vehicle is None:
        raise HTTPException(status_code=404, detail="车辆未绑定")
    return vehicle
