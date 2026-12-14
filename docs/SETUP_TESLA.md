# Tesla 官方接口接入指南（Fleet API + Fleet Telemetry）

本文按「从零到车辆开始推流」的顺序整理。涉及 Tesla 后台的字段名与限制以官方文档为准：
<https://developer.tesla.com/docs/fleet-api/fleet-telemetry>。

> 中国区开发者站点为 <https://developer.tesla.cn>，API 基地址为
> `https://fleet-api.prd.cn.vn.cloud.tesla.cn`。中国区应用通常需要中国主体资质，
> 审核周期与北美/欧洲不同，建议先确认资格再投入域名和服务器。

---

## 0. 先确认前置条件

| 项目 | 要求 |
| --- | --- |
| 车辆固件 | 2024.26+（通过 vehicle-command 代理下发配置）；Intel Atom 的 Model S/X 需 2025.20+ |
| 公网服务 | 域名 + 443 端口 + 有效 TLS 证书（车端会校验证书链） |
| 运行环境 | 能运行官方 `tesla/fleet-telemetry`（Docker 或二进制）、Redis、本 Python 服务 |
| 开发者应用 | Tesla 开发者账号、client_id / client_secret |
| 虚拟钥匙 | 必须与车辆配对，否则配置会被标记 `missing_key` |
| 费用 | Fleet API / Telemetry 按信号计费，提前阅读 Billing and Limits |

---

## 1. 创建 Tesla 开发者应用

1. 登录开发者站点，创建 Application。
2. 填写：
   - Redirect URI：`https://你的域名/oauth/tesla/callback`
   - 允许的 Origin：`https://你的域名`
   - Scopes：`openid offline_access vehicle_device_data vehicle_location vehicle_charging_cmds`
3. 记录 `client_id`、`client_secret`，填入后端 `.env`：
   ```env
   TESLA_REGION=cn            # 或 na / eu
   TESLA_CLIENT_ID=...
   TESLA_CLIENT_SECRET=...
   TESLA_REDIRECT_URI=https://你的域名/oauth/tesla/callback
   PUBLIC_BASE_URL=https://你的域名
   ```
4. OAuth 授权页必须是浏览器/H5（Tesla 登录不允许放在小程序 web-view 里稳定完成）。
   本项目采用「小程序发起 → 浏览器授权 → 回调 → 小程序轮询绑定码」的流程。

---

## 2. 生成应用密钥并托管公钥

```bash
openssl ecparam -name prime256v1 -genkey -noout -out private-key.pem
openssl ec -in private-key.pem -pubout -out public-key.pem
```

把公钥放到应用域名下（必须长期可访问）：

```
https://你的域名/.well-known/appspecific/com.tesla.3p.public-key.pem
```

> 公钥一旦用于配对就不能随意下线，否则已配对车辆可能报「应用未注册」。

---

## 3. 注册应用域名（partner_accounts）

先用 client_credentials 拿 partner token（注意 audience 必须是对应区域）：

```bash
curl -X POST https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token \
  -d "grant_type=client_credentials" \
  -d "client_id=$TESLA_CLIENT_ID" \
  -d "client_secret=$TESLA_CLIENT_SECRET" \
  -d "audience=https://fleet-api.prd.cn.vn.cloud.tesla.cn" \
  -d "scope=openid vehicle_device_data vehicle_location vehicle_charging_cmds"
```

然后注册域名：

```bash
curl -X POST "https://fleet-api.prd.cn.vn.cloud.tesla.cn/api/1/partner_accounts" \
  -H "Authorization: Bearer $PARTNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"domain":"你的域名"}'
```

北美把域名换成 `fleet-api.prd.na.vn.cloud.tesla.com`，欧洲换成 `...eu...`。

---

## 4. 配对虚拟钥匙

让车主在手机浏览器打开：

```
https://tesla.com/_ak/你的域名
```

会跳转到 Tesla App 完成配对（需要车主登录的是授权时同一个 Tesla 账号）。
之后可用 fleet_status 检查：

```bash
curl -X POST "https://fleet-api.prd.cn.vn.cloud.tesla.cn/api/1/vehicles/fleet_status" \
  -H "Authorization: Bearer $USER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"vins":["你的VIN"]}'
```

返回中 `key_paired_vins` 应包含该 VIN。

---

## 5. 准备遥测服务器（官方 Go 服务）

### 5.1 证书

- `server_cert` / `server_key`：你的域名证书（建议 fullchain + key）。
- `ca`（下发给车辆）：**生成服务端证书的完整证书链**的内容（不是路径）。
- `tls.ca_file`（Go 服务配置）：用于校验车辆客户端证书，通常留空使用内置 Tesla CA。

自签证书仅用于测试，且必须把自签 CA 内容作为 `ca` 下发；生产建议用公共 CA。

### 5.2 配置

复制 `server/fleet-telemetry/config.example.json` 为 `config.json`，关键项：

```json
{
  "namespace": "tesla",
  "transmit_decoded_records": true,
  "records": {
    "V": ["redis", "logger"],
    "connectivity": ["redis", "logger"],
    "alerts": ["logger"],
    "errors": ["logger"]
  },
  "redis": { "addrs": ["redis:6379"], "publish_vin_topics": true },
  "tls": {
    "server_cert": "/etc/certs/fullchain.pem",
    "server_key": "/etc/certs/privkey.pem"
  }
}
```

- `namespace=tesla` + `publish_vin_topics=true` → Redis 频道 `tesla_V_{VIN}`，与后端默认
  `REDIS_CHANNEL_PREFIX=tesla_V_` 对应。
- `transmit_decoded_records=true` → Redis 里是 JSON（protojson），后端才能直接解析。
- `tls` 只填服务端证书链与私钥；**不要填 `ca_file`**，Go 服务默认加载内置 Tesla CA
  来校验车辆客户端证书。

### 5.3 启动

```bash
docker compose -f server/docker-compose.yml up -d redis fleet-telemetry
```

或直接运行二进制：

```bash
./fleet-telemetry -config=/etc/fleet-telemetry/config.json
```

用官方脚本确认车端能验证你的证书：

```bash
./tools/check_server_cert.sh 你的域名
```

---

## 6. 启动 vehicle-command 代理

`fleet_telemetry_config` 必须通过代理签名。代理本身要求 TLS：

```bash
git clone https://github.com/teslamotors/vehicle-command.git
cd vehicle-command
go build ./cmd/tesla-http-proxy

mkdir -p config
openssl req -x509 -nodes -newkey ec \
  -pkeyopt ec_paramgen_curve:secp384r1 \
  -pkeyopt ec_param_enc:named_curve \
  -subj '/CN=localhost' \
  -keyout config/tls-key.pem -out config/tls-cert.pem \
  -sha256 -days 3650 \
  -addext "extendedKeyUsage = serverAuth" \
  -addext "keyUsage = digitalSignature, keyCertSign, keyAgreement"

./tesla-http-proxy \
  -tls-key config/tls-key.pem \
  -cert config/tls-cert.pem \
  -key-file /path/to/private-key.pem \
  -port 4443
```

后端配置：

```env
TESLA_PROXY_URL=https://localhost:4443
TESLA_PROXY_VERIFY_SSL=false     # 本地自签；生产建议换可信证书并设为 true
# 或 TESLA_PROXY_CA=/path/to/tls-cert.pem
```

> 代理只监听本机最安全；本服务与代理同机部署时用 `localhost` 即可。

---

## 7. 启动后端并绑定账号

```powershell
Set-Location server
Copy-Item .env.example .env
# 编辑 .env：Tesla、Redis、遥测域名/CA、微信配置
py -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

小程序流程：

1. `POST /api/auth/wx` 换取本服务 token；
2. `POST /api/tesla/bind/start` 得到授权 URL；
3. 在浏览器打开授权，Tesla 回调后端；
4. `GET /api/tesla/bind/status?code=...` 轮询结果；
5. `POST /api/vehicles/sync` 同步车辆。

---

## 8. 下发 Fleet Telemetry 配置

后端会调用：

```
POST {TESLA_PROXY_URL}/api/1/vehicles/fleet_telemetry_config
{
  "vins": ["VIN"],
  "config": {
    "hostname": "telemetry.你的域名",
    "port": 443,
    "ca": "-----BEGIN CERTIFICATE-----\n...fullchain...\n-----END CERTIFICATE-----",
    "exp": 1798761600,
    "fields": { "VehicleSpeed": {"interval_seconds": 1}, ... }
  }
}
```

接口：`POST /api/vehicles/{vin}/telemetry/configure`。需要 `.env` 中：

```env
TELEMETRY_HOSTNAME=telemetry.你的域名
TELEMETRY_PORT=443
TELEMETRY_CA_FILE=/etc/certs/fullchain.pem
# 也可以不用文件，直接一行 PEM（\n 会被还原成换行）
# TELEMETRY_CA=-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----
```

`create` 请求里的 `ca` 必须是**完整证书链文本**。后端推荐用
`TELEMETRY_CA_FILE` 直接读取 `fullchain.pem`，避免多行 PEM 写进 `.env`。
字段与频率在 `app/tesla/fleet.py` 的 `default_telemetry_config()` 中调整。

下发后轮询：

```
GET /api/vehicles/{vin}/telemetry/config
```

直到 `synced=true`。车辆休眠/离线时可能一直为 false，可先 `POST .../wake`。

常见返回：

| 结果 | 含义 |
| --- | --- |
| `updated_vehicles` | 成功 |
| `skipped_vehicles: missing_key` | 虚拟钥匙未配对 |
| `unsupported_firmware` | 固件过低 |
| `max_configs` | 该车已有 5 个第三方配置 |
| 412 | 证书 / 域名 / 公钥托管不符合要求，参考官方排错 |
| 429 | 该接口并发度为 1，避免同时下发多辆 |

---

## 9. 验证数据链路

```bash
redis-cli PSUBSCRIBE 'tesla_*'
```

应能看到 `tesla_V_{VIN}` 与 `tesla_connectivity_{VIN}`。消息形如：

```json
{"data":[{"key":"VehicleSpeed","value":{"floatValue":30}}],"vin":"...","createdAt":"..."}
```

后端订阅这些频道并聚合会话。验证：

```powershell
curl http://127.0.0.1:8000/api/live -H "Authorization: Bearer <token>"
curl http://127.0.0.1:8000/api/sessions -H "Authorization: Bearer <token>"
```

没有真实车辆时，用 `py scripts/mock_publisher.py` 验证完整链路。

---

## 10. 排错清单

- **车辆不连接**：证书链是否完整、域名是否公网可达、443 是否放行、`ca` 是否是完整链；
  用 `check_server_cert.sh` 验证。
- **配置一直不同步**：先唤醒车辆；确认 `skipped_vehicles`；检查虚拟钥匙与账号是否同一人。
- **Redis 收不到数据**：确认 `namespace=tesla`、`publish_vin_topics=true`、
  `transmit_decoded_records=true`，以及 `records.V` 包含 `redis`。
- **后端在线状态错误**：检查 `REDIS_CHANNEL_PREFIX` 与 Go 配置的 `namespace` 是否一致。
- **证书过期**：车端会静默停止连接，务必监控到期时间并提前续期、重新下发配置。
- **多实例**：Redis 消费者应在单实例运行，或做分片；会话状态目前在进程内。
- **数据合规**：位置、行程属于敏感数据，需在隐私政策中说明用途、存储期限与删除方式。
