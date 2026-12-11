"""安全工具：小程序 JWT（HMAC）、Tesla token 加密（Fernet）、OAuth state。"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

from cryptography.fernet import Fernet

from .config import settings


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def sign_token(payload: dict) -> str:
    body = _b64e(json.dumps(payload, separators=(",", ":")).encode())
    sig = hmac.new(settings.jwt_secret.encode(), body.encode(), hashlib.sha256).digest()
    return body + "." + _b64e(sig)


def verify_token(token: str) -> dict | None:
    try:
        body, sig = token.split(".", 1)
        expect = hmac.new(settings.jwt_secret.encode(), body.encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(expect, _b64d(sig)):
            return None
        data = json.loads(_b64d(body))
        if int(data.get("exp", 0)) < int(time.time()):
            return None
        return data
    except Exception:
        return None


def access_token(user_id: int) -> str:
    return sign_token({
        "uid": user_id,
        "typ": "access",
        "exp": int(time.time()) + settings.access_token_ttl_s,
    })


def oauth_state(user_id: int, nonce: str) -> str:
    return sign_token({
        "uid": user_id,
        "typ": "oauth",
        "nonce": nonce,
        "exp": int(time.time()) + 900,
    })


def _fernet() -> Fernet:
    if settings.token_enc_key:
        key = settings.token_enc_key.encode()
    else:
        # 未显式配置时从 JWT_SECRET 派生，保证重启后仍能解密
        key = base64.urlsafe_b64encode(hashlib.sha256(settings.jwt_secret.encode()).digest())
    return Fernet(key)


def encrypt_secret(value: str) -> str:
    return _fernet().encrypt(value.encode()).decode()


def decrypt_secret(value: str) -> str:
    return _fernet().decrypt(value.encode()).decode()
