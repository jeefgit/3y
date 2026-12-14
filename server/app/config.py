"""服务配置：全部通过环境变量注入，便于部署与本地开发。"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _bool(name: str, default: bool = False) -> bool:
    v = _env(name, "1" if default else "0").lower()
    return v in ("1", "true", "yes", "on")


def _int(name: str, default: int) -> int:
    try:
        return int(_env(name, str(default)))
    except ValueError:
        return default


def _load_dotenv() -> None:
    """极简 .env 加载：仅补充进程里不存在的变量。"""
    from pathlib import Path

    for candidate in (Path(".env"), Path(__file__).resolve().parent.parent / ".env"):
        if not candidate.is_file():
            continue
        for line in candidate.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value
        break


_load_dotenv()


# Tesla 区域 → Fleet API 基地址
TESLA_BASE_URLS = {
    "na": "https://fleet-api.prd.na.vn.cloud.tesla.com",
    "eu": "https://fleet-api.prd.eu.vn.cloud.tesla.com",
    "cn": "https://fleet-api.prd.cn.vn.cloud.tesla.cn",
}
TESLA_AUTH_URL = "https://auth.tesla.com/oauth2/v3/authorize"
TESLA_TOKEN_URL = "https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token"


@dataclass
class Settings:
    env: str = field(default_factory=lambda: _env("APP_ENV", "dev"))
    dev_mode: bool = field(default_factory=lambda: _bool("DEV_MODE", True))
    host: str = field(default_factory=lambda: _env("HOST", "0.0.0.0"))
    port: int = field(default_factory=lambda: _int("PORT", 8000))
    public_base_url: str = field(default_factory=lambda: _env("PUBLIC_BASE_URL", "http://localhost:8000"))

    # 数据库与密钥
    database_url: str = field(default_factory=lambda: _env("DATABASE_URL", "sqlite:///./data/fleet.db"))
    jwt_secret: str = field(default_factory=lambda: _env("JWT_SECRET", "dev-only-change-me"))
    token_enc_key: str = field(default_factory=lambda: _env("TOKEN_ENC_KEY", ""))
    access_token_ttl_s: int = field(default_factory=lambda: _int("ACCESS_TOKEN_TTL_S", 7 * 24 * 3600))

    # 微信小程序登录
    wx_appid: str = field(default_factory=lambda: _env("WX_APPID", ""))
    wx_secret: str = field(default_factory=lambda: _env("WX_SECRET", ""))

    # Tesla 开发者应用
    tesla_region: str = field(default_factory=lambda: _env("TESLA_REGION", "cn").lower())
    tesla_client_id: str = field(default_factory=lambda: _env("TESLA_CLIENT_ID", ""))
    tesla_client_secret: str = field(default_factory=lambda: _env("TESLA_CLIENT_SECRET", ""))
    tesla_redirect_uri: str = field(default_factory=lambda: _env("TESLA_REDIRECT_URI", "http://localhost:8000/oauth/tesla/callback"))
    tesla_scopes: str = field(default_factory=lambda: _env(
        "TESLA_SCOPES",
        "openid offline_access vehicle_device_data vehicle_location vehicle_charging_cmds",
    ))
    # vehicle-command 签名代理（fleet_telemetry_config / 命令走它）
    tesla_proxy_url: str = field(default_factory=lambda: _env("TESLA_PROXY_URL", "https://localhost:4443"))
    tesla_proxy_verify_ssl: bool = field(default_factory=lambda: _bool("TESLA_PROXY_VERIFY_SSL", False))
    tesla_proxy_ca: str = field(default_factory=lambda: _env("TESLA_PROXY_CA", ""))

    # Fleet Telemetry 官方服务器（Go）向 Redis 发布的数据
    redis_url: str = field(default_factory=lambda: _env("REDIS_URL", "redis://127.0.0.1:6379/0"))
    redis_channel_prefix: str = field(default_factory=lambda: _env("REDIS_CHANNEL_PREFIX", "tesla_V_"))
    # 留空时按 channel_prefix 自动推导，如 tesla_V_ → tesla_*
    redis_pattern: str = field(default_factory=lambda: _env("REDIS_PATTERN", ""))
    redis_connectivity_prefix: str = field(default_factory=lambda: _env("REDIS_CONNECTIVITY_PREFIX", "tesla_connectivity_"))
    telemetry_offline_ms: int = field(default_factory=lambda: _int("TELEMETRY_OFFLINE_MS", 5 * 60 * 1000))
    telemetry_enabled: bool = field(default_factory=lambda: _bool("TELEMETRY_ENABLED", True))

    # 下发给车辆的遥测配置（由官方 fleet-telemetry 服务接收）
    telemetry_hostname: str = field(default_factory=lambda: _env("TELEMETRY_HOSTNAME", ""))
    telemetry_port: int = field(default_factory=lambda: _int("TELEMETRY_PORT", 443))
    telemetry_ca: str = field(default_factory=lambda: _env("TELEMETRY_CA", "").replace("\\n", "\n"))
    # 推荐：直接用服务端证书链文件，避免把多行 PEM 塞进 .env
    telemetry_ca_file: str = field(default_factory=lambda: _env("TELEMETRY_CA_FILE", ""))
    telemetry_exp_days: int = field(default_factory=lambda: _int("TELEMETRY_EXP_DAYS", 30))

    # 计费/会话参数
    trip_exit_ms: int = field(default_factory=lambda: _int("TRIP_EXIT_MS", 15000))
    charge_exit_ms: int = field(default_factory=lambda: _int("CHARGE_EXIT_MS", 60000))
    park_exit_ms: int = field(default_factory=lambda: _int("PARK_EXIT_MS", 5000))

    @property
    def tesla_base_url(self) -> str:
        return TESLA_BASE_URLS.get(self.tesla_region, TESLA_BASE_URLS["na"])

    @property
    def redis_subscription_pattern(self) -> str:
        if self.redis_pattern:
            return self.redis_pattern
        # tesla_V_ → tesla_*，同时覆盖 connectivity 等其它记录
        namespace = self.redis_channel_prefix.split("_V_")[0] or "tesla"
        return f"{namespace}_*"


settings = Settings()
