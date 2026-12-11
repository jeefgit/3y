"""数据模型：多用户 + 每用户 Tesla 授权 + 车辆 + 会话 + 实时状态。"""
from __future__ import annotations

import time

from sqlalchemy import JSON, ForeignKey, Index, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


def now_ms() -> int:
    return int(time.time() * 1000)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    wx_openid: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    nickname: Mapped[str] = mapped_column(String(128), default="")
    created_at: Mapped[int] = mapped_column(default=now_ms)

    account: Mapped["TeslaAccount"] = relationship(back_populates="user", uselist=False)
    vehicles: Mapped[list["Vehicle"]] = relationship(back_populates="user")


class TeslaAccount(Base):
    """一个用户绑定一个 Tesla 账号。token 加密存储（Fernet）。"""
    __tablename__ = "tesla_accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    access_token: Mapped[str] = mapped_column(Text)
    refresh_token: Mapped[str] = mapped_column(Text)
    expires_at: Mapped[int] = mapped_column(default=0)  # epoch ms
    scope: Mapped[str] = mapped_column(Text, default="")
    region: Mapped[str] = mapped_column(String(8), default="cn")
    created_at: Mapped[int] = mapped_column(default=now_ms)
    updated_at: Mapped[int] = mapped_column(default=now_ms)

    user: Mapped[User] = relationship(back_populates="account")


class Vehicle(Base):
    __tablename__ = "vehicles"
    __table_args__ = (
        UniqueConstraint("user_id", "vin", name="uq_user_vin"),
        Index("ix_vehicle_vin", "vin"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    vin: Mapped[str] = mapped_column(String(32), index=True)
    display_name: Mapped[str] = mapped_column(String(128), default="")
    model: Mapped[str] = mapped_column(String(64), default="")
    telemetry_synced: Mapped[int] = mapped_column(default=0)
    telemetry_config: Mapped[dict] = mapped_column(JSON, default=dict)
    last_seen_at: Mapped[int] = mapped_column(default=0)
    created_at: Mapped[int] = mapped_column(default=now_ms)

    user: Mapped[User] = relationship(back_populates="vehicles")


class Session(Base):
    """行车 / 充电 / 停车会话。data 存各类型指标（JSON）。"""
    __tablename__ = "sessions"
    __table_args__ = (
        Index("ix_session_vin_type_start", "vin", "type", "start_at"),
    )

    id: Mapped[str] = mapped_column(String(128), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    vehicle_id: Mapped[int] = mapped_column(ForeignKey("vehicles.id", ondelete="CASCADE"))
    vin: Mapped[str] = mapped_column(String(32), index=True)
    type: Mapped[str] = mapped_column(String(16))
    start_at: Mapped[int] = mapped_column()
    end_at: Mapped[int] = mapped_column()
    duration_ms: Mapped[int] = mapped_column()
    ended_by: Mapped[str] = mapped_column(String(24), default="auto")
    data: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[int] = mapped_column(default=now_ms)


class LiveState(Base):
    __tablename__ = "live_states"

    vin: Mapped[str] = mapped_column(String(32), primary_key=True)
    updated_at: Mapped[int] = mapped_column(default=0)
    data: Mapped[dict] = mapped_column(JSON, default=dict)


class BindRequest(Base):
    """小程序发起 Tesla 授权后，用于轮询授权结果的绑定码。"""
    __tablename__ = "bind_requests"

    code: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    status: Mapped[str] = mapped_column(String(16), default="pending")  # pending|ok|failed
    message: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[int] = mapped_column(default=now_ms)
