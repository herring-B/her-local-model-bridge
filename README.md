# 本地模型桥（Local Model Bridge）

一个**独立、开源、由用户在自己机器上运行**的桌面工具，把本机模型能力接入实现了「本地模型桥协议」的平台。

平台本身不内置、不分发、也不代登录任何第三方模型服务；只要实现通用协议，就可以检测本机工具、配对设备、把 `local:*` 模型并入模型选择器、把生成任务交给本机执行、接收结果落库。算力来自用户本机。

> 当前版本（v0.1）已实现协议服务、配对、任务领取/上报/回传，以及一个用于联调的 **fake adapter**。
> 豆包网页自动化 adapter 是实验能力；它属于用户自选安装/使用的第三方能力，风险与维护由用户/社区承担。

## 它做什么

- 在 `127.0.0.1:17890` 提供本地 HTTP 协议（见 [PROTOCOL.md](./PROTOCOL.md)）；
- 与平台完成设备配对，密钥保存在系统凭据库；
- 向平台声明本机可用模型（`local:<adapter>:<model>`）；
- 领取任务 → 调用本地 adapter 生成 → 通过平台文件服务的预签名直传（失败回退平台中转）→ commit；
- 上报进度、响应取消、遵守任务截止时间。

## 安全边界

- 只绑定 `127.0.0.1`，不对局域网/公网开放；
- 校验 `Host` 必须是 `127.0.0.1`/`localhost`（防 DNS rebinding）；
- 配对后只接受配对时登记的平台 Origin；配对入口需要一次性配对码，输错达到阈值自动换码；
- 配对地址强制 https（本机回环除外），避免设备密钥在明文链路上传输；
- 设备密钥用 Electron `safeStorage`（Windows DPAPI / macOS Keychain / Linux secret service）加密落盘，不写日志、不返回给渲染进程；
- 不持有平台应用密钥或用户登录 token，只持有配对得到的设备密钥；
- 平台仍会校验成品大小/类型，不盲信本工具。

## 快速开始（开发）

要求 Node.js >= 20。

```bash
npm install
npm start
```

首次启动会显示 8 位配对码：

1. 打开平台 → 视频提示词页 → 模型选择 → 「连接本地程序」；
2. 输入本工具显示的配对码；
3. 平台完成配对后，把 `device_id` / `device_secret` 通过本机回环交给本工具；
4. 本工具显示「已连接平台」，平台的模型选择器出现「Fake 本地视频（联调用）」。

生产构建：

```bash
npm run dist      # electron-builder → release/
```

## 当前模型

| 模型 code | 说明 |
|---|---|
| `local:fake:video` | fake adapter：返回内置 1 秒样例视频，用于打通/联调整条链路 |
| `local:doubao:video-web` | 豆包网页自动化 adapter（实验）：在可见窗口里自动发送提示词并抓取生成视频 |

fake adapter 调试钩子：提示词包含 `__FAIL__` 会主动失败，包含 `__SLOW__` 会长时间生成（用于测试取消/超时）。

## 豆包网页 adapter（实验）

首次使用：

1. 点顶部「豆包登录窗口」，在弹出的窗口里登录豆包（扫码/验证码都由你自己完成）；
2. 保持窗口登录态（`persist:doubao` 分区会持久化 Cookie）；
3. 在平台选择「豆包视频（网页版·实验）」提交任务。

执行过程：

- 先点击豆包的「更多技能 → 视频生成」切到视频模式（输入框 placeholder 变为「描述你想要的视频」）；
- 自动定位 ProseMirror 输入框、填入最终提示词、等待发送键出现并点击；
- 发送后以编辑器被清空确认真的发出，避免「以为发了其实没发」；
- 如果选择器失效/找不到发送按钮，会把窗口留在前台提示你**手动发送**；
- 同时通过 `session.webRequest` 与页面 `<video>` 轮询捕获视频地址；
- 下载后走正常的 result-ticket / result-commit 回传（平台侧按平台规则结算）。

可调配置（选择器/URL/超时）：在应用 userData 目录放 `doubao.config.json`，字段见
[`src/main/adapters/doubao-config.ts`](src/main/adapters/doubao-config.ts)，重启生效。
豆包网页 DOM 经常变化，选择器无法保证长期有效；本 adapter 的第一目标是「手动发送也能回传」，
自动发送是增强项。

已知限制：

- 登录、滑块、短信验证等风控**不做绕过**，由用户在可见窗口自行完成；
- HLS / MediaSource（`blob:` 背后是 MediaSource）可能无法直接下载；优先使用页面暴露的 mp4/webm 地址；
- 网页改版会导致选择器失效，需要按 `doubao.config.json` 调整；
- 豆包网页可能是单实例/单会话，执行器按串行处理；
- 第三方服务条款与账号风险由用户自行承担。

## 目录

```
src/main/                Electron 主进程
  http-server.ts         本地协议服务（127.0.0.1）
  pairing.ts             配对码
  device-store.ts        设备密钥（safeStorage）
  backend-client.ts      平台 API 客户端
  job-runner.ts          领取 → 生成 → 上传 → commit
  adapters/              adapter 接口 + fake 实现
src/preload/             contextBridge 白名单
src/renderer/            状态/配对码 UI
src/shared/protocol.ts   协议类型
test/                    node:test 单测
```

## 测试

```bash
npm test
```

## 免责声明

本工具是开源软件，按 MIT 许可“按原样”提供。用户自行决定运行哪些 adapter、使用哪些第三方服务及其账号；由此产生的服务条款、账号状态、内容合规与费用责任由用户自行承担。项目不捆绑任何第三方账号、密钥或付费额度。
