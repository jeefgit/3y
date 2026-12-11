"""FastAPI 入口：``py -m uvicorn app.main:app --reload``（在 server/ 下执行）。"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .api import auth, sessions, telemetry, vehicles
from .config import settings
from .db import init_db
from .telemetry.consumer import RedisConsumer
from .telemetry.hub import hub

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    hub.bind_loop(asyncio.get_running_loop())
    hub.start()

    consumer: RedisConsumer | None = None
    if settings.telemetry_enabled:
        consumer = RedisConsumer(hub)
        consumer.start()
    else:
        log.info("TELEMETRY_ENABLED=false，未启动 Redis 消费者")

    log.info("tesla fleet backend ready env=%s dev_mode=%s region=%s",
             settings.env, settings.dev_mode, settings.tesla_region)
    try:
        yield
    finally:
        if consumer is not None:
            consumer.stop()
        await hub.stop()


app = FastAPI(
    title="Tesla Fleet Telemetry Backend",
    version="0.1.0",
    description="多用户 Tesla Fleet API / Fleet Telemetry 后端：OAuth、遥测接收、行车/充电/停车会话聚合。",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(vehicles.router)
app.include_router(sessions.router)
app.include_router(telemetry.router)


@app.get("/health")
def health():
    return {
        "ok": True,
        "env": settings.env,
        "devMode": settings.dev_mode,
        "telemetryEnabled": settings.telemetry_enabled,
        "teslaRegion": settings.tesla_region,
    }


@app.get("/")
def root():
    return {
        "service": "tesla-fleet-telemetry-backend",
        "docs": "/docs",
        "health": "/health",
        "live": "/api/live",
        "sessions": "/api/sessions",
    }
