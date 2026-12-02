# 本地模型桥协议 v1

本文是本工具（exe）与平台之间的契约。协议版本：`1`。

## 1. 角色与信任

| 角色 | 位置 | 职责 |
|---|---|---|
| 平台前端 | 浏览器（HTTPS） | 检测本机工具、合并模型、把 `job_id + claim_token` 交给本机 |
| 本地桥 exe | 用户机器 `127.0.0.1:17890` | 实现本文协议、执行生成、上报、上传成品 |
| 平台后端 | 服务器（HTTPS） | 配对设备、签发领取令牌、校验归属、落库/结算/超时清扫 |

- 本地桥只接受配对时登记的平台 Origin；`Host` 必须是 `127.0.0.1`/`localhost`。
- 本地桥 → 平台使用设备密钥：`Authorization: Bearer <device_id>.<device_secret>`。
- 平台从不主动连接本地端口；任务由前端触发、本机领取、本机出站回调。

## 2. 配对流程

```
1. exe 生成配对码，显示在窗口里（一次性、默认 10 分钟）
2. 用户把码输入平台「连接本地程序」
   浏览器 → 平台 POST /api/v1/local-bridges/pair（用户 JWT）
   平台 → 浏览器 {device_id, device_secret}（secret 只返回一次）
   浏览器 → exe POST /v1/pair {device_id, device_secret, pairing_code,
                              platform_origin, api_base_url}
   exe 校验配对码后加密保存设备密钥与平台地址
```

配对码由 exe 本地校验，平台不保存。`platform_origin` 必须与浏览器 `Origin` 一致。

## 3. 本地协议（浏览器 ↔ exe）

Base：`http://127.0.0.1:17890/v1`。端口冲突时依次尝试 17890–17899（前端可探测）。

CORS：回显已登记/允许的 Origin；预检允许 `Content-Type`；回
`Access-Control-Allow-Private-Network: true`；`Cache-Control: no-store`。

### `GET /health`

```json
{
  "protocol": "local-model-bridge",
  "version": 1,
  "device_id": "uuid|null",
  "paired": true,
  "models_ready": true,
  "busy": 0,
  "queue": 0
}
```

未配对时也允许读取（返回 `paired:false`），用于前端发现本机桥。

### `GET /models`

```json
{
  "models": [
    {
      "code": "local:fake:video",
      "name": "Fake 本地视频（联调用）",
      "mode": "video",
      "params": [
        {"key": "duration", "type": "number", "min": 1, "max": 10},
        {"key": "aspect_ratio", "type": "enum", "options": ["16:9", "9:16", "1:1"]}
      ],
      "capabilities": {
        "image_refs": true,
        "video_refs": true,
        "audio_refs": true,
        "first_last_frame": false,
        "max_duration_s": 10,
        "max_audio_refs": 3,
        "aspect_ratios": ["16:9", "9:16", "1:1"]
      },
      "adapter": {"id": "fake", "version": "0.1.0"}
    }
  ]
}
```

- `code` 固定命名空间 `local:<adapter>:<model>`，跨设备稳定。
- `params` 与平台模型参数同形（`key/type/min/max/options/max_count`）。
- `capabilities` 决定平台前端是否允许参考图/参考视频/参考音频等入口。

### `POST /pair`

```json
{
  "device_id": "uuid",
  "device_secret": "...",
  "pairing_code": "ABCD2345",
  "platform_origin": "https://app.example.com",
  "api_base_url": "https://api.example.com"
}
```

成功：`200 {"ok": true, "device_id": "..."}`。配对码错误/过期：`401`。

### `POST /generations`

```json
{"job_id": "uuid", "claim_token": "..."}
```

成功：`202 {"accepted": true, "duplicate": false, "job_id": "uuid"}`。
未配对：`409 not_paired`；来源不匹配：`403 origin_denied`。

exe 收到后向平台 claim，再异步执行；前端不等待生成完成。

错误体统一：

```json
{"error": {"code": "origin_denied", "message": "来源未配对"}}
```

错误码：`host_denied` / `origin_denied` / `origin_mismatch` / `invalid_pairing_code` / `not_paired` / `invalid_request` / `invalid_json` / `body_too_large` / `not_found` / `internal`。

## 4. 平台接口（exe ↔ 平台）

所有设备接口使用 `Authorization: Bearer <device_id>.<device_secret>`。

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| POST | `/api/v1/local-bridges/jobs/{job_id}/claim` | 设备 | 领取任务，返回 spec（含现签素材 URL） |
| POST | `/api/v1/local-bridges/jobs/{job_id}/events` | 设备 | 上报 `stage/progress/detail/upstream_task_id` |
| POST | `/api/v1/local-bridges/jobs/{job_id}/result-ticket` | 设备 | 申请成品直传票据；不可用时 `mode=relay` |
| POST | `/api/v1/local-bridges/jobs/{job_id}/result` | 设备 | relay 兜底：multipart 上传成品 |
| POST | `/api/v1/local-bridges/jobs/{job_id}/result-commit` | 设备 | 直传完成后 commit → 校验落库 → 结算 |
| POST | `/api/v1/local-bridges/jobs/{job_id}/fail` | 设备 | `{error, code?}`；`code=cancelled` 落取消 |
| GET | `/api/v1/local-bridges/jobs/{job_id}` | 设备 | 查询 `status/cancel_requested/deadline_at` |
| GET | `/api/v1/local-bridges/jobs/active` | 设备 | 重连后继续上报的活动任务 |

claim 回包：

```json
{
  "job_id": "uuid",
  "job_type": "shot_video_generate",
  "kind": "video",
  "model": "local:fake:video",
  "model_name": "Fake 本地视频（联调用）",
  "prompt": "最终提示词",
  "params": {"local_model": {}, "prompt": "..."},
  "provider_args": {"model": "local:fake:video", "duration": 5, "image_urls": ["..."]},
  "assets": [{"role": "reference_image", "url": "https://..."}],
  "limits": {"max_upload_bytes": 1073741824, "deadline_at": "2026-12-02T12:00:00Z"}
}
```

## 5. 成品上传

`result-ticket` 回包：

```json
{
  "mode": "direct",
  "ticket_id": "uuid",
  "upload_url": "https://tos.../_tmp/uploads/...?X-Amz-...",
  "method": "PUT",
  "headers": {"Content-Type": "video/mp4"},
  "expires_in": 1800,
  "expires_at": "2026-12-02T12:30:00Z",
  "max_size_bytes": 1073741824
}
```

- `mode=direct`：按 `method/headers` PUT 到 `upload_url`（对象存储），成功后调
  `result-commit {ticket_id, sha256}`。
- `mode=relay`：POST multipart（字段 `file`）到
  `<api_base_url><upload_url>`，平台代传平台文件服务。
- 成品必须是平台支持的媒体类型；大小受 `max_size_bytes` 约束。
- 临时文件由 exe 自行清理；未 complete 的对象由对象存储生命周期规则回收。

## 6. 任务生命周期

```
pending(等待领取)
  ├─ claim → running
  │    ├─ events → progress
  │    ├─ result-ticket → 上传 → result-commit → succeeded
  │    └─ fail → failed / cancelled
  ├─ 超过领取窗口 → failed（平台维护循环）
  └─ 超过 deadline → failed
```

- exe 应在生成期间每几秒查询 `GET /jobs/{job_id}`，看到 `cancel_requested` 或终态时停止本地任务。
- 平台取消后仍提交的结果会被拒绝；exe 应把本地产物丢弃。
- 页面刷新/桥后启动时，前端可调平台用户接口重新签发领取令牌；exe 用新令牌 claim。

## 7. 版本与兼容

- 本地协议版本由 `/health.version` 与配对时的 `protocol_version` 声明；平台当前支持 `1`。
- 不兼容时平台应隐藏本地模型并提示升级，不做静默兼容。
- adapter 版本独立于协议版本，由 `/models[].adapter.version` 暴露。
