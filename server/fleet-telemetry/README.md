# 证书目录

把**你的服务端证书链**放到这里（不要提交到仓库）：

- `fullchain.pem`：服务器证书 + 中间证书（Let's Encrypt 的 `fullchain.pem`）
- `privkey.pem`：对应的私钥

官方 Go 服务会用它作为 WSS 服务端证书；车辆通过你下发的 `ca`（同一份
`fullchain.pem` 的内容）验证它。

> 不需要旧版流程里的 `vehicle_device.app.cert` / `vehicle_device.CA.cert`。
> Go 服务默认使用内置 Tesla CA 校验证书客户端，因此 `config.json` 的 `tls`
> 不需要配置 `ca_file`。

然后复制配置：

```bash
cp config.example.json config.json
```

`docker-compose.yml` 会把本目录挂载到 Go 服务的 `/etc/certs`，并只读挂载到
Python 服务的 `/etc/certs`，供 `TELEMETRY_CA_FILE` 读取。
