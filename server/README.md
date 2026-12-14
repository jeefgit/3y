# Tesla Fleet Telemetry 后端（Python / FastAPI）

多用户 Tesla **官方**数据链路后端：

```
微信小程序 ──REST──▶ 本服务（FastAPI）
                     │  OAuth / token 刷新 / 车辆列表
                     │  Fleet API（vehicle_data / wake / fleet_telemetry_config）
                     │  Redis 订阅 ◀── tesla/fleet-telemetry（Go, mTLS + WSS）
                     └─ Detector：行车 / 充电 / 停车 会话聚合 ──▶ SQLite
```

> 不使用 BLE。数据来自 Tesla 官方 Fleet Telemetry 推流；`fleet_telemetry_config`
> 等签名请求通过 vehicle-command 代理发出。

## 目录

```
server/
├── app/
│   ├── main.py                 FastAPI 入口、生命周期
│   ├── config.py / db.py / models.py / security.py
│   ├── api/                    auth / vehicles / sessions / telemetry
│   ├── tesla/                  OAuth、Fleet API、token 刷新
│   └── telemetry/              fields 解码、detector 状态机、store、hub、Redis consumer
├── scripts/mock_publisher.py   无 Tesla 账号时的端到端模拟
├── tests/                      pytest
├── fleet-telemetry/            官方 Go 服务配置示例
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## 本地运行（无需 Tesla 账号）

要求：Python 3.11+（本机用 `py`），可选 Redis（不启动时消费者会自动重试，不影响 REST）。

```powershell
Set-Location server
py -m pip install -r requirements.txt
Copy-Item .env.example .env
py -m uvicorn app.main:app --reload
```

打开 <http://127.0.0.1:8000/docs> 查看接口。另开一个终端跑模拟：

```powershell
Set-Location server
py scripts/mock_publisher.py --scenario all
```

脚本会：模拟登录 → 注入一段「停车→行车→充电→停车」遥测 → 打印会话与统计。
`DEV_MODE=true` 时 `.env` 中的 Tesla / 微信配置可以全部留空。

## 单机部署（CentOS 7.9）

完整可照抄的步骤见 [`docs/DEPLOY_CENTOS7.md`](../docs/DEPLOY_CENTOS7.md)：
切 vault 源、安装兼容 EL7 的 Docker / Compose、firewalld 与 SELinux、
acme.sh 证书、`.env` 与 `config.json`、启动与自测。

## 接入真实 Tesla（概要）

完整步骤见 [`docs/SETUP_TESLA.md`](../docs/SETUP_TESLA.md)：

1. 在 <https://developer.tesla.com> 创建应用，选择区域（中国区用 `cn`）。
2. 准备公网域名 + TLS 证书，登记 OAuth redirect URI。
3. 部署官方 `tesla/fleet-telemetry`（`server/fleet-telemetry/config.example.json`），
   配置 Redis dispatcher、`namespace=tesla`、`transmit_decoded_records=true`。
4. 用 vehicle-command 生成密钥、到开发者后台托管公钥、给车辆配对虚拟钥匙。
5. 启动 vehicle-command proxy（默认 `https://localhost:4443`，自签证书需配 `TESLA_PROXY_VERIFY_SSL`）。
6. 填好 `.env`，小程序走绑定流程，调用「下发遥测配置」并等待 `synced=true`。

## 主要接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/wx` | 微信 code 登录，返回本服务 token |
| GET | `/api/auth/me` | 当前用户 / Tesla 绑定状态 |
| POST | `/api/tesla/bind/start` | 生成 Tesla 授权 URL（浏览器打开） |
| GET | `/oauth/tesla/callback` | Tesla OAuth 回调（保存 token、同步车辆） |
| GET | `/api/tesla/bind/status?code=` | 小程序轮询绑定结果 |
| POST | `/api/vehicles/sync` | 从 Fleet API 同步车辆 |
| GET | `/api/vehicles` | 车辆列表 + 实时快照 |
| POST | `/api/vehicles/{vin}/telemetry/configure` | 下发遥测配置（代理签名） |
| GET | `/api/vehicles/{vin}/telemetry/config` | 查询配置 / 是否 synced |
| POST | `/api/vehicles/{vin}/wake` | 唤醒车辆 |
| GET | `/api/live` / `/api/live/{vin}` | 实时状态（小程序轮询） |
| GET | `/api/sessions` | 会话列表（type/vin/since/until/分页） |
| GET | `/api/sessions/{id}` | 会话详情（含轨迹） |
| GET | `/api/stats?days=30` | 汇总统计与按天聚合 |
| POST | `/api/dev/simulate` | **仅 DEV** 批量回放遥测帧 |
| POST | `/api/dev/telemetry` | **仅 DEV** 注入单条遥测 |

鉴权：`Authorization: Bearer <token>`。

## 数据与判定

- `app/telemetry/fields.py`：Fleet Telemetry protojson → 统一快照（mph→km/h、mile→km、
  枚举→`P/R/N/D`、电量/充电状态/位置/门锁等）。
- `app/telemetry/detector.py`：行车/充电/停车状态机。
  - 进入迟滞：行车 2s、充电 3s、停车 8s；退出迟滞：15s / 60s / 5s。
  - 行车按速度积分里程与能耗（`PackVoltage × PackCurrent`），记录轨迹。
  - 充电优先用 `AC/DCChargingEnergyIn` 计数器，缺失时按功率积分，再缺失按 SOC 估算。
  - 停车记录 SOC 下降、是否解锁；过短会话自动丢弃。
- 车辆离线（超过 `TELEMETRY_OFFLINE_MS` 无数据）会结束当前会话并标记 `endedBy=disconnect`。

可以通过 `.env` 调整退出迟滞：`TRIP_EXIT_MS` / `CHARGE_EXIT_MS` / `PARK_EXIT_MS`。

## 测试

```powershell
Set-Location server
py -m pytest -q
```

## 安全提示

- `TESLA_CLIENT_SECRET`、`JWT_SECRET` 只放服务端；小程序绝不能持有。
- Tesla token 使用 Fernet 加密入库（`TOKEN_ENC_KEY` 或从 `JWT_SECRET` 派生）。
- 生产环境务必更换 `JWT_SECRET`、关闭 `DEV_MODE`、限制 CORS 来源。
- SQLite 适合单机起步；多实例部署请换 PostgreSQL 并给 Redis consumer 做单实例或分片。
