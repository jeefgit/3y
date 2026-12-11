"""Redis 消费者：订阅官方 fleet-telemetry 的 Redis dispatcher 频道。

官方 Go 服务使用 namespace=tesla、publish_vin_topics=true 时频道为：
- 数据：``tesla_V_{VIN}``
- 连接状态：``tesla_connectivity_{VIN}``
消息体在 ``transmit_decoded_records=true`` 下是 protojson 文本，例如：
{"data":[{"key":"VehicleSpeed","value":{"floatValue":30}}],"vin":"...","createdAt":"..."}
"""
from __future__ import annotations

import logging
import threading
import time

import redis

from ..config import settings
from .fields import decode_payload
from .hub import TelemetryHub

log = logging.getLogger("telemetry.consumer")


class RedisConsumer(threading.Thread):
    def __init__(self, hub: TelemetryHub):
        super().__init__(name="tesla-redis-consumer", daemon=True)
        self.hub = hub
        self._stop = threading.Event()

    # ── 生命周期 ──────────────────────────────────────────────
    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:  # noqa: D401
        pattern = settings.redis_subscription_pattern
        log.info("redis consumer starting url=%s pattern=%s", settings.redis_url, pattern)
        while not self._stop.is_set():
            client = None
            pubsub = None
            try:
                client = redis.Redis.from_url(settings.redis_url)
                pubsub = client.pubsub(ignore_subscribe_messages=True)
                pubsub.psubscribe(pattern)
                log.info("redis consumer subscribed pattern=%s", pattern)
                for message in pubsub.listen():
                    if self._stop.is_set():
                        break
                    if message is None or message.get("type") != "pmessage":
                        continue
                    self._handle(message.get("channel"), message.get("data"))
            except Exception as exc:  # noqa: BLE001
                if self._stop.is_set():
                    break
                log.warning("redis consumer error: %s (retry in 5s)", exc)
                self._stop.wait(5)
            finally:
                try:
                    if pubsub is not None:
                        pubsub.close()
                    if client is not None:
                        client.close()
                except Exception:  # noqa: BLE001
                    pass

    # ── 消息处理 ──────────────────────────────────────────────
    def _handle(self, channel, raw) -> None:
        if channel is None or raw is None:
            return
        if isinstance(channel, bytes):
            channel = channel.decode("utf-8", errors="ignore")
        channel = str(channel)
        vin, is_connectivity = self._parse_channel(channel)
        if not vin:
            return

        try:
            body = decode_payload(raw)
        except Exception as exc:  # noqa: BLE001
            log.warning("无法解析遥测消息 channel=%s: %s", channel, exc)
            return

        if is_connectivity:
            connected = self._connected(body)
            self.hub.submit(self.hub.mark_connectivity, vin, connected)
            return

        if isinstance(body, dict) and body.get("vin"):
            vin = str(body["vin"])
        self.hub.submit(self.hub.ingest, vin, body)

    def _parse_channel(self, channel: str) -> tuple[str | None, bool]:
        connectivity_prefix = settings.redis_connectivity_prefix
        if connectivity_prefix and channel.startswith(connectivity_prefix):
            return channel[len(connectivity_prefix):].strip("{}"), True
        prefix = settings.redis_channel_prefix
        if prefix and channel.startswith(prefix):
            return channel[len(prefix):].strip("{}"), False
        return None, False

    @staticmethod
    def _connected(body: dict) -> bool:
        if not isinstance(body, dict):
            return True
        value = body.get("connection") or body.get("status") or body.get("state") or ""
        return str(value).strip().lower() not in {"disconnected", "offline", "false", "0"}
