# 证书目录

把 Tesla 开发者后台为应用签发的证书放到这里（不要提交到仓库）：

- `vehicle_device.CA.cert`：Tesla 车辆 CA
- `vehicle_device.app.cert`：应用证书（服务端证书）
- `vehicle_device.app.key`：应用私钥

然后复制配置：

```powershell
Copy-Item config.example.json config.json
```

`docker-compose.yml` 会把本目录挂载到容器的 `/etc/certs`（只读）。
