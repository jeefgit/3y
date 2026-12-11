"""Tesla OAuth 2.0（第三方授权码 + refresh token 轮换）。"""
from __future__ import annotations

import time
from urllib.parse import urlencode

import httpx

from ..config import TESLA_AUTH_URL, TESLA_TOKEN_URL, settings


class TeslaAuthError(RuntimeError):
    pass


def build_authorize_url(state: str) -> str:
    params = {
        "response_type": "code",
        "client_id": settings.tesla_client_id,
        "redirect_uri": settings.tesla_redirect_uri,
        "scope": settings.tesla_scopes,
        "state": state,
        "prompt": "login",
    }
    return TESLA_AUTH_URL + "?" + urlencode(params)


def _token_request(data: dict) -> dict:
    if not settings.tesla_client_id or not settings.tesla_client_secret:
        raise TeslaAuthError("未配置 TESLA_CLIENT_ID / TESLA_CLIENT_SECRET")
    data = dict(data)
    data["client_id"] = settings.tesla_client_id
    data["client_secret"] = settings.tesla_client_secret
    data["audience"] = settings.tesla_base_url
    try:
        with httpx.Client(timeout=20) as client:
            resp = client.post(TESLA_TOKEN_URL, data=data)
    except httpx.HTTPError as exc:
        raise TeslaAuthError(f"请求 Tesla token 失败: {exc}") from exc
    if resp.status_code >= 400:
        raise TeslaAuthError(f"Tesla token 错误 {resp.status_code}: {resp.text[:300]}")
    body = resp.json()
    body["expires_at"] = int(time.time() * 1000) + int(body.get("expires_in", 8 * 3600)) * 1000
    return body


def exchange_code(code: str) -> dict:
    return _token_request({
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": settings.tesla_redirect_uri,
    })


def refresh_tokens(refresh_token: str) -> dict:
    return _token_request({
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
    })
