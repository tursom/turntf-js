# 实时功能：重连凭据、专用 Stream、轨迹与收件箱游标

本文适用于 Node SDK 的 WebSocket 与原生 UDS。两种传输共用 `client-v1alpha5` 登录、RPC、写队列与模型。本地 `proto/client.proto` 与服务端 `turntf/proto/client.proto` 同步，生成代码使用 `long_type_string`，所有 int64/uint64 均保留十进制字符串。

## 短期重连凭据

初连仍由 `credentials` 提供密码及唯一的用户选择器：`{ nodeId, userId }` 或 `loginName`。每次成功登录后，SDK 在当前 `Client` 内存中保存服务端返回的 `reconnect_token` 与 `reconnect_token_expires_at_unix`，并替换上次缓存。`onLogin` 的 `LoginInfo.reconnectToken` 与 `reconnectTokenExpiresAtUnix` 可读取这些信息；旧服务省略 token 时清除旧缓存，下次使用密码。

自动重连时保留原选择器并优先发送尚未过期的 token，密码字段置空。已过期则清缓存并使用配置的密码。token 认证返回 `unauthorized` 时，SDK 清除 token、通过 `onError` 报告并停止自动重试，不会自动改用密码继续尝试。业务确认后可以显式调用 `connect()`，开启一次新的密码登录周期。版本不匹配仍停止重连。

此缓存不落盘，也不影响 HTTP。`client.login()`、`client.loginWithPassword()` 和 `client.http` 仍单独请求 HTTP 登录获取 Bearer，业务自行保存和传入 HTTP token，不能把 reconnect token 当作 HTTP Bearer。

## 专用点对点 Stream

公开模型为 `StreamFrameRequest`、`StreamFramePushed` 和 `StreamFrameResult`。`StreamFrameInput` 是不含 `requestId` 的请求输入。专用帧直接使用 `ClientEnvelope.stream_frame`，接收使用 `ServerEnvelope.stream_frame`；已有 `client.relay()` 仍使用自己的 RelayEnvelope/Packet 协议，两者可同时使用。

| 字段 | 类型与语义 |
|---|---|
| `target` | 目标 `UserRef`，请求必填 |
| `targetSession` | 解析得到的目标 `SessionRef`，请求必填 |
| `streamId` | 恰好 16 字节的 `Uint8Array` |
| `kind` | `StreamFrameKind`，值见下表 |
| `epoch` | uint64 十进制字符串 |
| `offset` | uint64 十进制字符串，字节位置 |
| `window` | uint64 十进制字符串，接收端允许的绝对窗口上限 |
| `payload` | 原始字节，控制帧允许空数组 |
| `requestId` | 请求/结果中的 uint64 十进制字符串，由 SDK 分配 |

| kind | 常量 | 语义 |
|---|---|---|
| 1 | `Open` | 建立逻辑流 |
| 2 | `OpenAck` | 对端接受 Open |
| 3 | `Resume` | 以新 epoch 与累计 offset 恢复 |
| 4 | `Data` | 字节数据 |
| 5 | `Ack` | 累计 offset 与窗口确认 |
| 6 | `Close` | 关闭逻辑流 |

```ts
import { StreamFrameKind, type StreamFrameInput } from "@tursom/turntf-js";
import { randomBytes } from "node:crypto";

const target = { nodeId: "8192", userId: "1025" };
const resolved = await client.resolveUserSessions(target);
const targetSession = resolved.sessions.find((item) => item.transientCapable)?.session;
if (!targetSession) throw new Error("目标没有可用会话");

const open: StreamFrameInput = {
  target, targetSession, streamId: randomBytes(16), kind: StreamFrameKind.Open,
  epoch: "1", offset: "0", window: "65536", payload: new Uint8Array()
};

// 非零 request_id：等待服务端 result 或对应 request_id 的 error。
const result = await client.sendStreamFrameTracked(open, { timeoutMs: 10_000 });
console.log(result.requestId);

// request_id=0：只等待本地传输写成功，不等待服务端处理或目标接收。
await client.sendStreamFrame({ ...open, kind: StreamFrameKind.Close });
```

两个方法都支持 `signal` 与 `timeoutMs`，默认使用 `requestTimeoutMs`。同一条连接上的帧进入现有串行写队列，同流调用顺序得以保留；tracked 等待服务端结果不占用写队列，响应可以乱序返回。超时、取消后清除对应 pending，断线使 pending 失败且不重放；已经写出的操作无法通过取消撤销。UDS 在半帧写出或背压等待中取消会关闭原连接，防止帧串扰。

`StreamFrameResult` 只包含 `requestId`，表示服务端完成本帧处理，不能替代目标的 `OpenAck` 或累计 `Ack`。`request_id=0` 没有成功结果，无法归属到请求的错误经 `onError` 报告。

接收方通过新增的可选回调消费：

```ts
class StreamHandler extends NopHandler {
  override async onStreamFrame(frame: StreamFramePushed): Promise<void> {
    // frame.sender / recipient / sourceSession 可用于向原会话回帧。
    console.log(frame.kind, frame.epoch, frame.offset, frame.payload.length);
  }
}
```

`onStreamFrame` 按帧读取顺序启动，SDK 不等待异步回调完成，因此回调内可以等待 tracked 回复。异步回调的完成顺序由业务控制；需要串行处理时应按流建立自己的消费队列。已有直接实现 `Handler` 的代码不必增加此回调。

这里提供帧收发 API，业务负责字节流状态机中的 Open/OpenAck、窗口、累计确认、Resume 屏障、旧 epoch 过滤、连续 offset 与 Close。datagram 方案尚未上线，本模块没有对应 API。

## 可选发送轨迹

WS/UDS 的 `sendMessage`、`postMessage`、`sendPacket`、`postPacket` 均接受 `traceRequested?: boolean`。默认不开启，显式开启后发送 wire 字段 `trace_requested`，结果在原有 `Message.traceId?` 或 `RelayAccepted.traceId?` 中可读，不改变旧返回结构。

```ts
const sent = await client.sendMessage(target, Buffer.from("hello"), { traceRequested: true });
console.log(sent.seq, sent.traceId);
```

HTTP 的 `postMessage` 同样接受此选项并返回 `Message.traceId?`。HTTP `postPacket` 保持 `Promise<void>`，需要受理信息或轨迹时调用新增的 `postPacketWithResult`：

```ts
const accepted = await client.http.postPacketWithResult(
  httpToken, target.nodeId, target, Buffer.from("hello"), DeliveryMode.BestEffort,
  { traceRequested: true }
);
console.log(accepted.packetId, accepted.traceId);
```

持久消息的发送选项还支持 `syncMode: "force_sync" | "no_sync"`，映射服务端已有持久化同步策略。trace ID 可供管理员在服务端轨迹保留期内查询，受理结果仍不表示目标已收到消息。

## recipient 游标

`MessageCursor` 现在包含可选 `recipient?: UserRef`。SDK 从收到的消息生成完整的 `(recipient, nodeId, seq)`，映射、保存、ACK 和重连的 `seen_messages` 全程保留。自定义存储应把 recipient 纳入唯一键，避免用户、频道或广播收件箱相同 node/seq 互相覆盖。

`MemoryCursorStore` 按三元组分别保存，并深拷贝 recipient；缺 recipient 的旧游标保留独立的 legacy 键。旧存储仍可返回 `{ nodeId, seq }`，SDK 原样上报，服务端会按当前登录用户自身收件箱解释。

持久化顺序保持 `saveMessage → saveCursor → ack → onMessage`，发送响应的消息也使用该流程。

## 当前用户选择器与 RPC 覆盖

按服务端 proto 注释，WS/UDS 以下方法支持省略选择器或显式 `{ nodeId: "0", userId: "0" }`：

- `getUser()`、`listMessages()`。
- 用户元数据 `get/upsert/deleteUserMetadata(undefined, key, ...)`、`scanUserMetadata()`。
- `listAttachments()`，允许无类型过滤、订阅或黑名单类型。
- 订阅/黑名单的附件写删；保留位置参数的方法用 `undefined` 表示当前用户，如 `subscribeChannel(undefined, channel)`、`blockUser(undefined, blocked)`。

`channel_manager` / `channel_writer` 的 owner 仍需明确指定；管理操作 `updateUser` / `deleteUser` 与 `resolveUserSessions` 也要求明确目标。只填一半的零值或负数引用仍拒绝。

当前 `ClientEnvelope` 的所有已上线公共 RPC 都有高级方法：用户 CRUD/list、消息发送和查询、附件 CRUD/list、metadata CRUD/scan、事件和运维、集群和在线会话、ping/ack，以及专用 Stream。`OperationsStatus.eventLogTrim?` 同步映射现有协议的事件日志裁剪状态。realtime 入口仍遵循服务端受限 RPC 集，支持专用 Stream、瞬时包、在线会话/节点查询、ping/ack，不允许持久发送和管理 RPC。

这些行为由 `test/sdk-sync.test.ts` 对 WS 与 UDS 跑同一组本地协议回归；HTTP trace 另有 mock fetch 测试。真服务互通与跨 SDK 功能矩阵由父会话统一验证。
