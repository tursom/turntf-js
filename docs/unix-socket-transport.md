# Node 原生 Unix socket 传输

`ClientOptions.unixSocketPath?: string` 非空时，`Client` 使用 `node:net` 原生流连接。
省略或设置为空字符串时保留 WebSocket；路径不做 trim，相对路径以进程工作目录为准。
仅选择 UDS 时动态加载 `node:net`，UDS 需要支持 Unix socket 的 Node 环境及文件系统。
容器间应共享 socket 所在目录，避免只挂载单个 socket inode；文件与目录权限由部署方配置。

`baseUrl` 仍然必填且保留原有 URL 约定。它供 `client.http` 和 HTTP 登录 helper 使用。
实时 UDS 登录不发 HTTP 请求，也没有 HTTP-over-UDS、HTTP Upgrade 或静默 WebSocket 回退。
自动重连始终使用同一个 UDS 路径；服务重启替换 socket 后会重新拨号。

## 握手与帧

连接后先发送 8 字节握手，服务端没有单独的握手确认：

| realtimeStream | 握手十六进制 | 会话模式 |
|---|---|---|
| `false`（默认） | `54 4e 54 46 01 01 00 00` | 普通客户端，同 `/ws/client` |
| `true` | `54 4e 54 46 01 02 00 00` | realtime，同 `/ws/realtime` |

随后第一帧为 `LoginRequest`，协议版本为 `client-v1alpha5`；初连使用密码，后续优先使用未过期重连 token。
传输版本 `1` 与登录协议版本是独立字段。mode 2 的 RPC 范围由服务端 realtime 规则约束，
它不会通过传输适配额外获得持久化或管理能力。`transientOnly` 登录标志保持原有语义。

双向帧均为 `uint32 BE payload length + raw protobuf`，长度不包含 4 字节头。
`unixMaxFrameBytes?: number` 默认为 `1048576`（1 MiB），启用 UDS 时只接受整数 `1..8388608`。
`0` 不是默认值；未启用 UDS 时跳过该选项校验。此上限同时约束入站和出站的完整 protobuf payload，
业务 body 必须留出 Envelope 的编码开销；部署时应与服务端上限协调。

读侧使用 paused socket，逐次读取 4 字节头，验证 `1 <= length <= limit` 后才分配单帧 payload。
读取按剩余字节推进，支持头或 payload 拆包、多帧合并，不累计应用层 Buffer / 帧队列；
等待中的持久消息/瞬时包 handler 通过 Node 可读流 highWaterMark 和内核 socket 缓冲向上游传播背压。
专用 `onStreamFrame` 异步回调不阻塞 reader；业务应按需限制自己的消费队列。
无效长度立即报 `ProtocolError` 并关闭连接；半个帧头或 payload 后 EOF 报 truncated `ProtocolError`。
帧间正常 EOF 属于连接中断，非法 protobuf 同样终止当前会话。

写侧复用 `Client` 的串行写链，头与 payload 分别提交，不额外拼接复制 payload。
每次写等待 write callback，并在 `write()` 返回 false 时等待 `drain`，不向 Node 写队列无限追加。
调用者主动并发发起的 RPC 仍会排队，占用相应请求内存，应按业务流量控制并发。

## 生命周期、取消与可靠性

- `connect({ signal, timeoutMs })` 取消或超时会关闭尚未登录的连接、终止该次运行周期与退避等待；
  客户端仍可显式重新 `connect()`。并发 `connect()` 共用一个运行周期，取消其中一个未完成的建连会终止该周期。
- RPC 取消或超时会清理对应 pending。排队但尚未写出的请求会被跳过；已完整写出的请求可能已在服务端执行，
  取消不代表撤销服务端操作，晚到响应无法完成其他请求。
- 若在部分帧写出或等待背压期间取消，销毁整条连接，防止后续请求接在半帧后；
  其他 pending 按断线处理，是否重连由原有 `reconnect` 选项决定。
- `close()` 终止拨号、登录读、退避、背压等待和已连接 pending，清空 `sessionRef`，停止重连；可重复调用。
  与既有行为一致，正在执行的用户 handler / CursorStore Promise 需要由用户实现自行完成。
- 每条连接持有自己的 socket、读状态和写等待；写任务捕获原连接对象，不能在重连后发送到新连接。
  read loop 在 dispatch 前核对当前连接身份，requestId 在重连后继续递增，旧响应不能污染新 pending。
- 持久消息保留 `saveMessage → saveCursor → ack → onMessage` 顺序；`sendMessage` 响应使用同一流程。
  每次重连重新加载 `loadSeenMessages()`。

本地 proto/generated 已同步服务端的 `reconnect_token`、专用 `StreamFrame`、trace 和 recipient 游标。
WS/UDS 共用 token 缓存并在登录成功时轮换，过期使用密码；token 的 unauthorized 清缓存并停止自动重试，
需显式 `connect()` 才重新密码登录。HTTP Bearer 独立。
`sendStreamFrame` 只等待本地写成功，`sendStreamFrameTracked` 等待服务端 result/error；断线失败不重放。
两者直接发送专用帧，已有 Relay/Packet 保留。完整模型与示例见 [实时功能](realtime-features.md)。

## 验证

`test/unix.test.ts` 使用真实 `node:net` AF_UNIX mock server，独立读取握手和 protobuf 长度帧。
覆盖 mode 1/2、密码登录、乱序 ping、多帧合并、逐字节拆包、消息与瞬时包推送、持久化 ack、
重连游标恢复、pending 清理、上下限校验、超限头、半帧 EOF、非法 protobuf、取消、关闭及大帧背压。
HTTP helper 在 UDS 启用时仍调用原 HTTP URL；测试禁止构造 WebSocket，以检查没有静默回退。
`test/sdk-sync.test.ts` 另对 WS/UDS 共跑 token、Stream 乱序/错误/断线/取消、trace、recipient 游标和自作用选择器回归。

```bash
npm run typecheck
npm test
npm run build
npm run pack:check
```

这些是 SDK mock server 验证。部署验收还应连接实际 turntf 服务，验证两个 mode 的
账号登录、Ping/Pong 与瞬时包推送，以及 mode 1 的持久消息收发。
