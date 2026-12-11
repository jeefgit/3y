"""登录与 Tesla 授权绑定。

小程序端流程：
1. ``POST /api/auth/wx`` 用 wx.login 的 code 换自己的 access token；
2. ``POST /api/tesla/bind/start`` 拿到 Tesla 授权 URL；
3. 小程序把 URL 复制/用浏览器打开，完成 Tesla 登录；
4. 回调 ``GET /oauth/tesla/callback`` 保存 token 并同步车辆；
5. 小程序轮询 ``GET /api/tesla/bind/status?code=...`` 得到结果。
"""
from __future__ import annotations

import logging
import secrets

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from ..config import settings
from ..models import BindRequest, User
from ..security import access_token, oauth_state, verify_token
from ..tesla.oauth import TeslaAuthError, build_authorize_url, exchange_code
from ..tesla.service import save_tokens
from .deps import current_user, get_db

log = logging.getLogger("api.auth")
router = APIRouter(tags=["auth"])


class WxLoginBody(BaseModel):
    code: str
    nickname: str = ""


def wx_openid(code: str) -> str:
    if not settings.wx_appid or not settings.wx_secret:
        if not settings.dev_mode:
            raise HTTPException(status_code=500, detail="未配置 WX_APPID / WX_SECRET")
        return f"dev-{code}"
    params = {
        "appid": settings.wx_appid,
        "secret": settings.wx_secret,
        "js_code": code,
        "grant_type": "authorization_code",
    }
    try:
        with httpx.Client(timeout=15) as client:
            resp = client.get("https://api.weixin.qq.com/sns/jscode2session", params=params)
        body = resp.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail=f"微信登录失败: {exc}") from exc
    if body.get("errcode"):
        raise HTTPException(status_code=400, detail=f"微信登录失败: {body.get('errmsg') or body['errcode']}")
    openid = body.get("openid")
    if not openid:
        raise HTTPException(status_code=502, detail="微信未返回 openid")
    return str(openid)


@router.post("/api/auth/wx")
def wx_login(body: WxLoginBody, db: DbSession = Depends(get_db)):
    openid = wx_openid(body.code)
    user = db.query(User).filter(User.wx_openid == openid).first()
    if user is None:
        user = User(wx_openid=openid, nickname=body.nickname or "")
        db.add(user)
    elif body.nickname:
        user.nickname = body.nickname
    db.commit()
    db.refresh(user)
    return {
        "token": access_token(user.id),
        "user": {"id": user.id, "nickname": user.nickname or "Tesla 车主"},
    }


@router.get("/api/auth/me")
def me(user: User = Depends(current_user), db: DbSession = Depends(get_db)):
    from ..models import TeslaAccount, Vehicle

    account = db.query(TeslaAccount).filter(TeslaAccount.user_id == user.id).first()
    count = db.query(Vehicle).filter(Vehicle.user_id == user.id).count()
    return {
        "id": user.id,
        "nickname": user.nickname,
        "teslaBound": account is not None,
        "vehicleCount": count,
    }


def _start_bind(user: User, db: DbSession) -> dict:
    if not settings.tesla_client_id or not settings.tesla_client_secret:
        raise HTTPException(status_code=400, detail="尚未配置 TESLA_CLIENT_ID / TESLA_CLIENT_SECRET")
    nonce = secrets.token_urlsafe(18)
    state = oauth_state(user.id, nonce)
    db.add(BindRequest(code=nonce, user_id=user.id, status="pending"))
    db.commit()
    return {"code": nonce, "state": state, "url": build_authorize_url(state)}


@router.post("/api/tesla/bind/start")
def bind_start(user: User = Depends(current_user), db: DbSession = Depends(get_db)):
    return _start_bind(user, db)


@router.post("/api/tesla/oauth/start")
def oauth_start(user: User = Depends(current_user), db: DbSession = Depends(get_db)):
    return _start_bind(user, db)


@router.get("/api/tesla/bind/status")
def bind_status(
    code: str,
    user: User = Depends(current_user),
    db: DbSession = Depends(get_db),
):
    request = db.get(BindRequest, code)
    if request is None or request.user_id != user.id:
        raise HTTPException(status_code=404, detail="绑定请求不存在")
    return {"status": request.status, "message": request.message}


def _page(title: str, message: str, ok: bool) -> HTMLResponse:
    color = "#16a34a" if ok else "#dc2626"
    html = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title></head>
<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#0b0f14;color:#e5e7eb">
<div style="max-width:420px;margin:18vh auto;padding:28px;border-radius:18px;background:#111827;text-align:center">
<div style="font-size:44px;color:{color}">{'✓' if ok else '!'}</div>
<h1 style="font-size:20px;margin:12px 0">{title}</h1>
<p style="color:#9ca3af;line-height:1.7">{message}</p>
<p style="margin-top:22px"><a href="javascript:window.close()" style="color:#60a5fa">关闭页面</a></p>
</div></body></html>"""
    return HTMLResponse(html, status_code=200 if ok else 400)


@router.get("/oauth/tesla/callback")
def oauth_callback(
    code: str = "",
    state: str = "",
    error: str = "",
    db: DbSession = Depends(get_db),
):
    payload = verify_token(state) if state else None
    if not payload or payload.get("typ") != "oauth":
        return _page("授权失败", "state 无效或已过期，请回到小程序重新发起授权。", False)

    user_id = int(payload.get("uid") or 0)
    nonce = str(payload.get("nonce") or "")
    bind = db.get(BindRequest, nonce) if nonce else None

    def fail(message: str) -> HTMLResponse:
        if bind is not None:
            bind.status = "failed"
            bind.message = message
            db.commit()
        return _page("授权失败", message, False)

    if error:
        return fail(f"Tesla 返回错误：{error}")
    if not code:
        return fail("缺少授权码 code")

    try:
        token = exchange_code(code)
    except TeslaAuthError as exc:
        log.warning("tesla code exchange failed: %s", exc)
        return fail(str(exc))

    try:
        save_tokens(db, user_id, token)
    except Exception as exc:  # noqa: BLE001
        log.exception("save tesla token failed")
        return fail(f"保存授权失败：{exc}")

    message = "Tesla 账号已绑定"
    try:
        from .vehicles import sync_vehicles

        vehicles = sync_vehicles(db, user_id)
        message = f"Tesla 账号已绑定，同步到 {len(vehicles)} 辆车"
    except Exception as exc:  # noqa: BLE001
        log.warning("sync vehicles after bind failed: %s", exc)
        message = "Tesla 账号已绑定，但车辆同步失败，请回小程序手动同步"

    if bind is not None:
        bind.status = "ok"
        bind.message = message
        db.commit()
    return _page("授权成功", message, True)
