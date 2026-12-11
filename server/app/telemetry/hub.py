"""遥测中枢：接收 Redis 数据 → 合并快照 → 驱动 Detector → 落库。

线程模型：
- Redis 消费在独立线程里；
- Detector / 落库在 FastAPI 的 asyncio 事件循环里，消费线程通过
  ``submit()``（call_soon_threadsafe）把消息送进来，避免共享状态竞争。
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from dataclasses import dataclass, field

from ..config import settings
from . import store
from .detector import Detector
from .fields import extract_updates

log = logging.getLogger("telemetry.hub")


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class VinState:
    vin: str
    snap: dict = field(default_factory=dict)
    last_msg: int = 0
    online: bool = False
    detector: Detector | None = None
    last_persist: int = 0


class TelemetryHub:
    def __init__(self) -> None:
        self._states: dict[str, VinState] = {}
        self._loop: asyncio.AbstractEventLoop | None = None
        self._task: asyncio.Task | None = None
        self._running = False
        self._guard = threading.Lock()

    # ── 生命周期 ──────────────────────────────────────────────
    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    async def run(self) -> None:
        self._running = True
        log.info("telemetry hub started (offline_ms=%s)", settings.telemetry_offline_ms)
        try:
            while self._running:
                await asyncio.sleep(1)
                try:
                    self.tick()
                except Exception:  # noqa: BLE001  不让单次异常杀死后台循环
                    log.exception("telemetry tick failed")
        finally:
            log.info("telemetry hub stopped")

    def start(self) -> asyncio.Task:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self.run())
        return self._task

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass
            self._task = None

    # ── 线程安全入口 ──────────────────────────────────────────
    def submit(self, fn, *args, **kwargs) -> None:
        """从任意线程把一个调用丢回事件循环。"""
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        loop.call_soon_threadsafe(lambda: fn(*args, **kwargs))

    # ── 数据写入 ──────────────────────────────────────────────
    def _state(self, vin: str) -> VinState:
        state = self._states.get(vin)
        if state is None:
            state = VinState(vin=vin)
            state.detector = Detector(vin, self._on_session)
            self._states[vin] = state
        return state

    def ingest(self, vin: str, payload: dict, at: int | None = None) -> None:
        """在事件循环线程内调用：合并一条遥测 Payload。"""
        if not vin or not isinstance(payload, dict):
            return
        with self._guard:
            state = self._state(vin)
            updates = extract_updates(payload)
            if updates:
                state.snap.update(updates)
            state.last_msg = int(at or _now_ms())
            state.online = True

    def mark_connectivity(self, vin: str, connected: bool) -> None:
        if not vin:
            return
        state = self._state(vin)
        if connected:
            state.online = True
        else:
            # 断开后立即判离线；重连后必须等新的数据消息才恢复在线
            state.last_msg = 0
            state.online = False

    # ── 周期性推进 ────────────────────────────────────────────
    def tick(self, at: int | None = None) -> None:
        now = int(at or _now_ms())
        for state in list(self._states.values()):
            online = bool(state.last_msg) and (now - state.last_msg) <= settings.telemetry_offline_ms
            state.online = online
            if state.detector is not None:
                try:
                    state.detector.tick(now, state.snap, online)
                except Exception:  # noqa: BLE001
                    log.exception("detector tick failed vin=%s", state.vin)
            if now - state.last_persist >= 2000:
                state.last_persist = now
                data = dict(state.snap)
                data["online"] = online
                data["lastSeenAt"] = state.last_msg
                try:
                    store.upsert_live(state.vin, data, state.last_msg or now)
                except Exception:  # noqa: BLE001
                    log.exception("live state persist failed vin=%s", state.vin)

    def _on_session(self, data: dict) -> None:
        try:
            saved = store.save_session(str(data.get("vin") or ""), data)
            if saved:
                log.info("session saved vin=%s type=%s duration=%sms",
                         data.get("vin"), data.get("type"), data.get("durationMs"))
        except Exception:  # noqa: BLE001
            log.exception("session persist failed vin=%s", data.get("vin"))

    # ── 查询 ──────────────────────────────────────────────────
    def live_state(self, vin: str) -> dict | None:
        state = self._states.get(vin)
        if state is None:
            return store.get_live(vin)
        data = dict(state.snap)
        data["online"] = state.online
        data["lastSeenAt"] = state.last_msg
        active = state.detector.active(int(time.time() * 1000)) if state.detector else None
        return {"vin": vin, "updatedAt": state.last_msg, "data": data, "active": active}

    def all_live(self, vins: list[str] | None = None) -> list[dict]:
        persisted = store.get_live_all(vins)
        out: dict[str, dict] = dict(persisted)
        for vin in list(self._states.keys()):
            if vins and vin not in vins:
                continue
            snapshot = self.live_state(vin)
            if snapshot is not None:
                out[vin] = snapshot
        return list(out.values())

    def reset(self, vin: str | None = None) -> None:
        with self._guard:
            if vin:
                self._states.pop(vin, None)
            else:
                self._states.clear()


hub = TelemetryHub()
