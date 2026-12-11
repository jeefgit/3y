"""Tesla 客户端工厂：按用户取有效 token，401 时自动刷新一次。"""
from __future__ import annotations

import time

from sqlalchemy.orm import Session as DbSession

from ..config import settings
from ..models import TeslaAccount, now_ms
from ..security import decrypt_secret, encrypt_secret
from .fleet import FleetClient
from .oauth import refresh_tokens


def get_account(db: DbSession, user_id: int) -> TeslaAccount | None:
    return db.query(TeslaAccount).filter(TeslaAccount.user_id == user_id).first()


def save_tokens(db: DbSession, user_id: int, token: dict) -> TeslaAccount:
    account = get_account(db, user_id)
    if account is None:
        account = TeslaAccount(
            user_id=user_id,
            access_token=encrypt_secret(token["access_token"]),
            refresh_token=encrypt_secret(token.get("refresh_token", "")),
            expires_at=int(token.get("expires_at", 0)),
            scope=str(token.get("scope", "")),
            region=settings.tesla_region,
        )
        db.add(account)
    else:
        account.access_token = encrypt_secret(token["access_token"])
        # refresh token 单次使用，Tesla 每次刷新都会轮换，必须保存新值
        if token.get("refresh_token"):
            account.refresh_token = encrypt_secret(token["refresh_token"])
        account.expires_at = int(token.get("expires_at", 0))
        if token.get("scope"):
            account.scope = str(token["scope"])
        account.region = settings.tesla_region
        account.updated_at = now_ms()
    db.commit()
    db.refresh(account)
    return account


def access_token_for(db: DbSession, user_id: int) -> tuple[str, str]:
    """返回 (access_token, region)，必要时刷新。"""
    account = get_account(db, user_id)
    if account is None:
        raise LookupError("尚未绑定 Tesla 账号")
    if account.expires_at and account.expires_at - 60_000 < int(time.time() * 1000):
        refresh = decrypt_secret(account.refresh_token)
        token = refresh_tokens(refresh)
        account = save_tokens(db, user_id, token)
    return decrypt_secret(account.access_token), account.region


def client_for(db: DbSession, user_id: int, proxy: bool = False) -> FleetClient:
    token, region = access_token_for(db, user_id)
    return FleetClient(token, region=region, proxy=proxy)
