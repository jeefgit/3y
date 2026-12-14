# CentOS 7.9 单机部署手册（可照抄执行）

适用：CentOS Linux release 7.9.2009 (Core)，单台公网服务器部署
`redis` + `tesla/fleet-telemetry` + Python API。

> **CentOS 7 已于 2024-06-30 EOL**，官方不再提供安全更新。本手册只是让现有机器
> 先跑起来；有条件请直接迁移到 Rocky Linux 9 / AlmaLinux 9 / Ubuntu 22.04 LTS
> （见附录 B）。下面所有命令默认以 `root` 执行。

---

## 0. 先确认这些信息

| 变量 | 示例 | 说明 |
| --- | --- | --- |
| 公网 IP | `1.2.3.4` | 云厂商安全组也要放行 22/80/443 |
| 域名 | `telemetry.example.com` | A 记录指向上面 IP |
| 代码目录 | `/opt/tesla/3y` | 下文统一用这个路径 |
| 运行用户 | `root` | 非 root 请自行加 sudo |

服务器规格建议：**2 vCPU / 2 GB / 40 GB SSD / 3–5 Mbps / 独立公网 IPv4**。
内存只有 2 GB 时务必做第 1.3 步的 swap，否则 Docker 构建可能 OOM。

快速体检：

```bash
cat /etc/redhat-release
getenforce
systemctl is-active firewalld
ip -4 addr show scope global
free -h
df -h /
```

---

## 1. 系统初始化

### 1.1 把 yum 源切到 vault（CentOS 7 必做）

`mirror.centos.org` 已下线，不切源会全部 404：

```bash
cd /etc/yum.repos.d
cp -a CentOS-Base.repo CentOS-Base.repo.bak

sed -i 's|^mirrorlist=|#mirrorlist=|' CentOS-*.repo
sed -i 's|^#baseurl=http://mirror.centos.org/centos/\$releasever|baseurl=https://vault.centos.org/7.9.2009|' CentOS-*.repo

grep -E '^\[|^baseurl' CentOS-Base.repo | head -20
```

确认输出里是 `https://vault.centos.org/7.9.2009/...`，然后：

```bash
yum clean all
yum makecache
```

> 如果某个仓库仍报 404（如 `centosplus` / `fasttrack`），用
> `yum-config-manager --disable <仓库名>` 关掉即可，不影响后续安装。

### 1.2 基础工具与时间同步

TLS 和 OAuth 都要求系统时间准确：

```bash
yum -y install yum-utils git curl vim chrony bind-utils
systemctl enable --now chronyd
chronyc tracking
```

`Leap status` 应为 `Normal`。

### 1.3 添加 swap（内存 ≤ 2 GB 时）

```bash
if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=1M count=2048 status=progress
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile swap swap defaults 0 0' >> /etc/fstab
fi
swapon --show
free -h
```

---

## 2. 安装 Docker（固定 EL7 可用的最后版本）

CentOS 7 上 Docker 官方仓库最后可用的是 **docker-ce 26.1.4 / compose 2.27.x**，
不指定版本时装上的就是仓库里最后的 EL7 包。

```bash
yum-config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo

yum -y install docker-ce docker-ce-cli containerd.io \
               docker-buildx-plugin docker-compose-plugin

systemctl enable --now docker

docker version
docker compose version
docker run --rm hello-world
```

预期：`docker 26.1.4`、`Docker Compose version v2.27.x`。

### 2.1 国内网络：`GPG key retrieval failed ... curl#35`

`curl#35` 是拉 `https://download.docker.com/.../gpg` 时连接被重置。先确认：

```bash
curl -I https://download.docker.com/linux/centos/gpg
curl -I https://mirrors.aliyun.com/docker-ce/linux/centos/gpg
```

第一个失败、第二个返回 200，就改用国内镜像：

```bash
rm -f /etc/yum.repos.d/docker-ce.repo
curl -fsSL https://mirrors.aliyun.com/docker-ce/linux/centos/docker-ce.repo \
  -o /etc/yum.repos.d/docker-ce.repo
sed -i 's|download.docker.com|mirrors.aliyun.com/docker-ce|g' /etc/yum.repos.d/docker-ce.repo

yum clean all
yum makecache
yum -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

其他可用镜像（替换上面的地址即可）：

| 镜像 | docker-ce.repo 地址 |
| --- | --- |
| 腾讯云 | `https://mirrors.cloud.tencent.com/docker-ce/linux/centos/docker-ce.repo` |
| 华为云 | `https://mirrors.huaweicloud.com/docker-ce/linux/centos/docker-ce.repo` |
| 中科大 | `https://mirrors.ustc.edu.cn/docker-ce/linux/centos/docker-ce.repo` |

镜像的 gpg 也拉不到时，手动导入：

```bash
curl -fsSL https://mirrors.aliyun.com/docker-ce/linux/centos/gpg -o /tmp/docker.asc
rpm --import /tmp/docker.asc
```

实在不行先跳过校验装（仅用于确认是网络问题，不建议长期）：

```bash
yum -y install --nogpgcheck docker-ce docker-ce-cli containerd.io \
               docker-buildx-plugin docker-compose-plugin
```

服务器只能走代理时：

```bash
export http_proxy=http://<代理地址>:<端口>
export https_proxy=http://<代理地址>:<端口>
```

如果错误同时提示证书 `not yet valid`，先修时间：`chronyc tracking`。

如果报缺 `container-selinux`：

```bash
yum -y install container-selinux
```

如果 `docker compose` 提示找不到命令（仓库里插件装不上），手动放二进制：

```bash
mkdir -p /usr/libexec/docker/cli-plugins
curl -fL https://github.com/docker/compose/releases/download/v2.27.1/docker-compose-linux-x86_64 \
  -o /usr/libexec/docker/cli-plugins/docker-compose
chmod +x /usr/libexec/docker/cli-plugins/docker-compose
docker compose version
```

可选：锁死版本，避免以后误升级到不支持 EL7 的包：

```bash
yum -y install yum-plugin-versionlock
yum versionlock docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

如果机器上装过旧版 `docker` / `podman`，先卸掉避免冲突：

```bash
yum -y remove docker docker-client docker-common docker-engine podman 2>/dev/null || true
```

---

## 3. 防火墙与 SELinux

### 3.1 firewalld

```bash
systemctl enable --now firewalld

firewall-cmd --permanent --add-service=ssh
firewall-cmd --permanent --add-service=http
firewall-cmd --permanent --add-service=https
firewall-cmd --reload
firewall-cmd --list-all
```

云服务器还要在控制台安全组放行 **22 / 80 / 443**。

仅自测期间临时开 API 端口（重启后失效，测完删掉）：

```bash
firewall-cmd --add-port=8000/tcp
# 测完：firewall-cmd --remove-port=8000/tcp
```

**不要开放 6379。** compose 已把 Redis 绑定在 `127.0.0.1`。

### 3.2 SELinux

```bash
getenforce
```

- `Enforcing`：不用改，compose 里的挂载已带 `:z` 标签。
- 容器报 `Permission denied` 时先看审计：

```bash
ausearch -m avc -ts recent
ls -Z /opt/tesla/3y/server/data /opt/tesla/3y/server/fleet-telemetry/certs
```

临时排查可 `setenforce 0`，确认后改回 `setenforce 1`，不要长期关闭。

---

## 4. 拉取代码

```bash
mkdir -p /opt/tesla
cd /opt/tesla

# 公开仓库
git clone https://github.com/jeefgit/3y.git

# 私有仓库用 PAT（把 <USER> <PAT> 换成自己的）
# git clone https://<USER>:<PAT>@github.com/jeefgit/3y.git

cd /opt/tesla/3y/server
mkdir -p data fleet-telemetry/certs
```

目录说明：

```
/opt/tesla/3y/server/
├── .env                          # 第 5 步生成（不入库）
├── data/                         # SQLite（不入库）
├── fleet-telemetry/
│   ├── config.json               # 第 6 步生成（不入库）
│   └── certs/fullchain.pem       # 第 7 步证书
│       └── privkey.pem
├── Dockerfile
└── docker-compose.yml
```

---

## 5. 生成 `.env`

```bash
cd /opt/tesla/3y/server
cp .env.example .env

# 生成 JWT 密钥
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" .env

# 自测阶段 API 还没上 HTTPS，先填 http；真实绑定前再改成 https://api.域名
sed -i "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=http://<公网IP>:8000|" .env

# 遥测服务域名（第 7 步证书必须与它一致）
sed -i "s|^TELEMETRY_HOSTNAME=.*|TELEMETRY_HOSTNAME=telemetry.example.com|" .env
sed -i "s|^TESLA_REDIRECT_URI=.*|TESLA_REDIRECT_URI=https://telemetry.example.com/oauth/tesla/callback|" .env

grep -vE '^\s*#|^\s*$' .env
```

`.env` 里几个关键项（其余保持默认即可）：

```env
DEV_MODE=true                                   # 自测保持 true，接入真实 Tesla 前改 false
PUBLIC_BASE_URL=http://<公网IP>:8000            # 有 HTTPS 反代后改 https://api.域名
TELEMETRY_HOSTNAME=telemetry.example.com        # 必须与证书 CN/SAN 一致
TELEMETRY_PORT=443
TELEMETRY_CA_FILE=/etc/certs/fullchain.pem      # 容器内路径，不要改
```

> 修改 `.env` 后必须重建容器才生效：
> `docker compose up -d --force-recreate api`

Tesla / 微信凭据（`TESLA_CLIENT_ID`、`WX_APPID` 等）等申请下来再填。

---

## 6. 生成 fleet-telemetry 配置

```bash
cd /opt/tesla/3y/server
cp fleet-telemetry/config.example.json fleet-telemetry/config.json
cat fleet-telemetry/config.json
```

示例配置已经是对接本项目的：`namespace=tesla`、`publish_vin_topics=true`、
`transmit_decoded_records=true`、Redis 分发、证书路径 `/etc/certs/*.pem`。
一般不需要改。

---

## 7. 申请域名证书（Phase B 前必须完成）

前提：`telemetry.example.com` 的 A 记录已指向本机，且 80 端口未被占用。

```bash
dig +short telemetry.example.com    # 应返回本机公网 IP
```

### 方式 A：DNS API 验证（推荐，不用开 80，可自动续期）

以阿里云为例（腾讯云用 `dns_dp`，Cloudflare 用 `dns_cf`）：

```bash
curl https://get.acme.sh | sh -s email=you@example.com
source ~/.bashrc

export Ali_Key="你的AccessKeyId"
export Ali_Secret="你的AccessKeySecret"

~/.acme.sh/acme.sh --issue --dns dns_ali -d telemetry.example.com --keylength ec-256
```

### 方式 B：80 端口 standalone（没有 DNS API 时）

CentOS 7 的 EPEL 已归档，socat 从这里装：

```bash
cat > /etc/yum.repos.d/epel-archive.repo <<'EOF'
[epel-archive]
name=EPEL 7 archive
baseurl=https://archives.fedoraproject.org/pub/archive/epel/7/$basearch
enabled=1
gpgcheck=0
EOF

yum -y install socat

curl https://get.acme.sh | sh -s email=you@example.com
source ~/.bashrc
~/.acme.sh/acme.sh --issue --standalone -d telemetry.example.com --keylength ec-256
```

### 安装证书到项目目录

```bash
~/.acme.sh/acme.sh --install-cert -d telemetry.example.com --ecc \
  --key-file       /opt/tesla/3y/server/fleet-telemetry/certs/privkey.pem \
  --fullchain-file /opt/tesla/3y/server/fleet-telemetry/certs/fullchain.pem \
  --reloadcmd      "cd /opt/tesla/3y/server && docker compose restart fleet-telemetry"

ls -l /opt/tesla/3y/server/fleet-telemetry/certs
openssl x509 -in /opt/tesla/3y/server/fleet-telemetry/certs/fullchain.pem \
  -noout -subject -issuer -dates
crontab -l | grep acme    # 自动续期任务
```

> - 车端会校验证书链，`fullchain.pem` 必须是完整链（acme.sh 默认就是）。
> - 老固件可能不信任 Let's Encrypt 的根，如果车端一直连不上，换 DigiCert /
>   Sectigo 等商业证书再试。
> - 大陆服务器用 80/443 对外提供服务需要域名备案，否则请用香港/海外节点。

---

## 8. 启动与自测

### 8.1 Phase A：不依赖证书，先验证 API + Redis

```bash
cd /opt/tesla/3y/server
docker compose up -d redis api
docker compose ps
docker compose logs --tail=50 api

curl -s -o /dev/null -w 'API /docs -> %{http_code}\n' http://127.0.0.1:8000/docs
docker compose exec -T redis redis-cli ping
```

预期 `200` 和 `PONG`。跑一遍端到端模拟（注入停车→行车→充电→停车）：

```bash
docker compose exec -T api python scripts/mock_publisher.py --scenario all
```

能打印会话列表和统计即说明 API + 数据库 + Redis 消费链路正常
（模拟数据直接推给 API，不经过 Go 服务）。

### 8.2 Phase B：启动官方 fleet-telemetry

证书就位后：

```bash
cd /opt/tesla/3y/server
docker compose up -d
docker compose ps
docker compose logs --tail=100 fleet-telemetry
```

三个容器都应为 `Up`。验证 TLS 和端口：

```bash
ss -lntp | grep -E ':443|:8000|:6379'

openssl s_client -connect 127.0.0.1:443 -servername telemetry.example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates

curl -sk -o /dev/null -w 'TLS -> %{http_code}\n' https://127.0.0.1/
```

`6379` 只能监听 `127.0.0.1`，不能是 `0.0.0.0`。

---

## 9. 日常运维

### 更新代码

```bash
cd /opt/tesla/3y
git pull --ff-only
cd server
docker compose up -d --build
```

### 备份

```bash
tar czf /root/tesla-backup-$(date +%F).tgz \
  -C /opt/tesla/3y \
  server/data server/.env server/fleet-telemetry/config.json
```

Redis 数据在 Docker volume `server_redis-data` 里，需要时再单独备份。

### 看日志

```bash
cd /opt/tesla/3y/server
docker compose logs -f --tail=100 api fleet-telemetry
```

### 证书续期

acme.sh 已自动写入 cron；确认续期后重启 Go 服务：

```bash
crontab -l
~/.acme.sh/acme.sh --list
```

### 接入真实 Tesla 前

1. 填好 `TESLA_CLIENT_ID` / `TESLA_CLIENT_SECRET` / 微信配置；
2. `DEV_MODE=false`、`APP_ENV=prod`；
3. 解决 443 共用（见附录 A），把 `PUBLIC_BASE_URL` 改成 `https://api.域名`；
4. `docker compose up -d --force-recreate api`；
5. 按 [SETUP_TESLA.md](SETUP_TESLA.md) 完成虚拟钥匙、vehicle-command 代理与配置下发。

---

## 10. 常见问题

| 现象 | 处理 |
| --- | --- |
| `yum` 全部 404 | 第 1.1 步没生效；检查 `baseurl` 是否指向 `vault.centos.org/7.9.2009` |
| `docker compose` 未知命令 | 插件未装，按第 2 步手动放二进制 |
| `docker-ce` 冲突 | 先卸载系统自带的 `docker*` / `podman` |
| 容器 `Permission denied` 挂载目录 | SELinux；确认 compose 有 `:z`，看 `ausearch -m avc -ts recent` |
| `fleet-telemetry` 启动即退出 | 多半是证书文件不存在或路径不对，`docker compose logs fleet-telemetry` |
| API 连不上 Redis | compose 会把 `REDIS_URL` 覆盖成 `redis://redis:6379/0`，不要改成 127.0.0.1 |
| 443 被占用 | `ss -lntp \| grep 443`，停掉 httpd/nginx 或改端口 |
| 证书更新后车端不重连 | 证书 reload 后需要重新下发遥测配置（`exp` 内有效） |
| 时间漂移导致 TLS 失败 | `chronyc tracking`，确保 Leap status Normal |

---

## 附录 A：443 端口共用（接入真实 OAuth 前再做）

当前拓扑里 Go 服务独占 443，API 在 8000。Tesla OAuth 回调要求 HTTPS，
所以真实绑定前必须二选一：

1. **加一个公网 IP（最简单）**：Go 绑 IP1:443，API 用 Nginx/uvicorn 绑 IP2:443。
2. **Nginx `stream` + `ssl_preread` 按 SNI 分流**：
   - `telemetry.域名` → Go（容器内改监听 8443，443 由 Nginx 接）
   - `api.域名` → API 的 HTTPS 反代
   - 证书需同时包含两个域名（acme.sh 加 `-d api.域名`）

这两种都需要改 compose 端口和证书 SAN，等 Tesla 应用下来后单独实施，
不要在第 8 步之前改。

---

## 附录 B：建议迁移到受支持的系统

CentOS 7 的 Docker、Go、OpenSSL 都停留在旧版本，长期跑公网服务不合适。
新机器建议直接选：

- Rocky Linux 9 / AlmaLinux 9（与 CentOS 最接近）
- Ubuntu 22.04 / 24.04 LTS

迁移时只需带走：`server/.env`、`server/data/fleet.db`、`server/fleet-telemetry/`
（配置 + 证书），然后在新机器执行第 2、3、4、8 步即可。
