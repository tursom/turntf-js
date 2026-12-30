import { createServer as createHTTPServer } from "node:http";
import { createServer as createUnixServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Client, DeliveryMode, DisconnectedError, MemoryCursorStore, NopHandler,
  StreamFrameKind, cursorFromProto, cursorToProto, hashedPassword, proto,
  type ClientOptions, type LoginInfo, type StreamFrameInput, type StreamFramePushed
} from "../src/index";
import { createDeferred, type Deferred } from "../src/utils";

const user = { nodeId: "4096", userId: "1025" };
const target = { nodeId: "8192", userId: "1030" };
const session = { servingNodeId: "8192", sessionId: "target-session" };
const password = hashedPassword("$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234");
const frame: StreamFrameInput = {
  target, targetSession: session, streamId: new Uint8Array(16).fill(42),
  kind: StreamFrameKind.Data, epoch: "18446744073709551615", offset: "9007199254740993",
  window: "18446744073709551615", payload: new Uint8Array([0, 255])
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function loginReply(token = "", expires = "0", id = "session-1"): proto.ServerEnvelope {
  return proto.ServerEnvelope.create({ body: { oneofKind: "loginResponse", loginResponse: proto.LoginResponse.create({
    protocolVersion: "client-v1alpha5", user: proto.User.create({ ...user, username: "alice" }),
    sessionRef: { servingNodeId: user.nodeId, sessionId: id },
    reconnectToken: token, reconnectTokenExpiresAtUnix: expires
  }) } });
}
function errorReply(requestId: string, code = "not_found"): proto.ServerEnvelope {
  return proto.ServerEnvelope.create({ body: { oneofKind: "error", error: { requestId, code, message: "denied" } } });
}
function resultReply(requestId: string): proto.ServerEnvelope {
  return proto.ServerEnvelope.create({ body: { oneofKind: "streamFrameResult", streamFrameResult: { requestId } } });
}
function streamRequest(env: proto.ClientEnvelope): proto.StreamFrameRequest {
  if (env.body.oneofKind !== "streamFrame") throw new Error(`expected streamFrame, got ${env.body.oneofKind}`);
  return env.body.streamFrame;
}
function loginRequest(env: proto.ClientEnvelope): proto.LoginRequest {
  if (env.body.oneofKind !== "login") throw new Error("expected login");
  return env.body.login;
}

/** 两种真实本地传输共用用例，wire fixture 独立读写 protobuf。 */
class Peer {
  readonly requests = new Queue<proto.ClientEnvelope>();
  constructor(readonly send: (env: proto.ServerEnvelope) => void, readonly disconnect: () => void) {}
  read() { return this.requests.next(); }
}
class Queue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Deferred<T>[] = [];
  push(value: T) { const waiter = this.waiters.shift(); if (waiter) waiter.resolve(value); else this.values.push(value); }
  next(): Promise<T> { const value = this.values.shift(); if (value != null) return Promise.resolve(value);
    const waiter = createDeferred<T>(); this.waiters.push(waiter); return waiter.promise; }
}
async function fixture(mode: "WS" | "UDS", options: Partial<ClientOptions> = {}) {
  const peers = new Queue<Peer>();
  let count = 0;
  let baseUrl = "http://127.0.0.1:1";
  let unixSocketPath: string | undefined;
  if (mode === "WS") {
    const server = createHTTPServer();
    const wss = new WebSocketServer({ server });
    const sockets = new Set<WebSocket>();
    wss.on("connection", (socket) => {
      sockets.add(socket); count++;
      const peer = new Peer((env) => socket.send(proto.ServerEnvelope.toBinary(env)), () => socket.terminate());
      socket.on("message", (data) => peer.requests.push(proto.ClientEnvelope.fromBinary(new Uint8Array(data as Buffer))));
      peers.push(peer);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address == null || typeof address === "string") throw new Error("missing address");
    baseUrl = `http://127.0.0.1:${address.port}`;
    cleanup.push(async () => {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
  } else {
    const dir = await mkdtemp(join(tmpdir(), "turntf-sync-"));
    unixSocketPath = join(dir, "client.sock");
    const sockets = new Set<Socket>();
    const server = createUnixServer((socket) => {
      sockets.add(socket); count++;
      const peer = new Peer((env) => {
        const payload = proto.ServerEnvelope.toBinary(env);
        const header = Buffer.alloc(4); header.writeUInt32BE(payload.length);
        socket.write(Buffer.concat([header, payload]));
      }, () => socket.destroy());
      let remaining = Buffer.alloc(0); let handshake = true;
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        remaining = Buffer.concat([remaining, chunk]);
        if (handshake) {
          if (remaining.length < 8) return;
          expect(remaining.subarray(0, 8)).toEqual(Buffer.from([84, 78, 84, 70, 1, options.realtimeStream ? 2 : 1, 0, 0]));
          remaining = remaining.subarray(8); handshake = false;
        }
        while (remaining.length >= 4) {
          const length = remaining.readUInt32BE(0);
          if (remaining.length < 4 + length) break;
          peer.requests.push(proto.ClientEnvelope.fromBinary(new Uint8Array(remaining.subarray(4, 4 + length))));
          remaining = remaining.subarray(4 + length);
        }
      });
      peers.push(peer);
    });
    await new Promise<void>((resolve) => server.listen(unixSocketPath, resolve));
    cleanup.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    });
  }
  const client = new Client({ baseUrl, ...(unixSocketPath == null ? {} : { unixSocketPath }),
    credentials: { loginName: "alice.login", password }, reconnect: false,
    initialReconnectDelayMs: 5, maxReconnectDelayMs: 5, pingIntervalMs: 60_000, requestTimeoutMs: 500, ...options });
  cleanup.push(() => client.close());
  return { client, next: () => peers.next(), count: () => count,
    async connect(reply = loginReply()) {
      const promise = client.connect(); const peer = await peers.next();
      const login = loginRequest(await peer.read()); peer.send(reply); await promise;
      return { peer, login };
    } };
}

for (const mode of ["WS", "UDS"] as const) describe(`${mode} SDK 同步`, () => {
  it("缓存/轮换短期 token，token 拒绝后停止自动重试，显式 connect 才回密码，HTTP Bearer 独立", async () => {
    const logins: LoginInfo[] = [];
    const errors: unknown[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ token: "http-bearer" }));
    const handler = new class extends NopHandler {
      override onLogin(info: LoginInfo) { logins.push(info); }
      override onError(error: unknown) { errors.push(error); }
    }();
    const f = await fixture(mode, { reconnect: true, handler, fetch });
    const expires = String(Math.floor(Date.now() / 1_000) + 300);
    const first = await f.connect(loginReply("token-1", expires));
    expect(first.login).toMatchObject({ loginName: "alice.login", password: password.encoded, reconnectToken: "" });
    first.peer.disconnect();
    const second = await f.next();
    expect(loginRequest(await second.read())).toMatchObject({ loginName: "alice.login", password: "", reconnectToken: "token-1" });
    second.send(loginReply("token-2", expires, "session-2"));
    await vi.waitFor(() => expect(logins).toHaveLength(2));
    expect(logins[1]).toMatchObject({ reconnectToken: "token-2", reconnectTokenExpiresAtUnix: expires });
    expect(await f.client.loginWithPassword("alice.login", password)).toBe("http-bearer");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ login_name: "alice.login", password: password.encoded });
    second.disconnect();
    const third = await f.next();
    expect(loginRequest(await third.read())).toMatchObject({ password: "", reconnectToken: "token-2" });
    third.send(errorReply("0", "unauthorized"));
    await vi.waitFor(() => expect(errors).toContainEqual(expect.objectContaining({ code: "unauthorized" })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(f.count()).toBe(3);
    const retrying = f.client.connect(); const fourth = await f.next();
    expect(loginRequest(await fourth.read())).toMatchObject({ password: password.encoded, reconnectToken: "" });
    fourth.send(loginReply("token-4", expires, "session-4")); await retrying;
  });

  it.each(["expired", "absent"])("%s token 在重连时使用密码，node/user 选择器保持不变", async (kind) => {
    const f = await fixture(mode, { credentials: { ...user, password }, reconnect: true });
    const first = await f.connect(loginReply(kind === "expired" ? "expired-token" : "", "1"));
    first.peer.disconnect(); const second = await f.next();
    expect(loginRequest(await second.read())).toMatchObject({ user, loginName: "", password: password.encoded, reconnectToken: "" });
    second.send(loginReply("", "0", "session-2"));
    await vi.waitFor(() => expect(f.client.sessionRef?.sessionId).toBe("session-2"));
  });

  it("登录响应省略 token 时清除先前缓存", async () => {
    const f = await fixture(mode, { reconnect: true });
    const first = await f.connect(loginReply("token-1", String(Math.floor(Date.now() / 1_000) + 300)));
    first.peer.disconnect(); const second = await f.next();
    expect(loginRequest(await second.read()).reconnectToken).toBe("token-1");
    second.send(loginReply("", "0", "session-2"));
    await vi.waitFor(() => expect(f.client.sessionRef?.sessionId).toBe("session-2"));
    second.disconnect(); const third = await f.next();
    expect(loginRequest(await third.read())).toMatchObject({ password: password.encoded, reconnectToken: "" });
    third.send(loginReply());
  });

  it("stream 本地写成功与 tracked 分离，FIFO 写入、乱序 result/error 精确路由，uint64 不丢精度", async () => {
    const f = await fixture(mode, { realtimeStream: true });
    const { peer } = await f.connect();
    for (const kind of Object.values(StreamFrameKind)) {
      await f.client.sendStreamFrame({ ...frame, kind });
      expect(streamRequest(await peer.read())).toEqual({ ...frame, kind, requestId: "0" });
    }
    const pending = [f.client.sendStreamFrameTracked(frame), f.client.sendStreamFrameTracked({ ...frame, offset: "9007199254740994" })];
    const failed = expect(pending[0]).rejects.toMatchObject({ code: "not_found" });
    const first = streamRequest(await peer.read()); const second = streamRequest(await peer.read());
    expect(BigInt(first.requestId)).toBeGreaterThan(0n);
    expect(first.offset).toBe("9007199254740993"); expect(second.offset).toBe("9007199254740994");
    peer.send(resultReply(second.requestId)); peer.send(errorReply(first.requestId));
    expect(await pending[1]).toEqual({ requestId: second.requestId }); await failed;
    const ping = f.client.ping(); const req = await peer.read();
    if (req.body.oneofKind !== "ping") throw new Error("ping missing");
    peer.send(proto.ServerEnvelope.create({ body: { oneofKind: "pong", pong: req.body.ping } })); await ping;
    const waiting = f.client.sendStreamFrameTracked(frame);
    const disconnected = expect(waiting).rejects.toBeInstanceOf(DisconnectedError);
    await peer.read(); peer.disconnect(); await disconnected;
  });

  it("stream 超时/取消/断线后不重放，晚到结果不能完成新请求", async () => {
    const f = await fixture(mode, { reconnect: true }); const { peer } = await f.connect();
    const timed = f.client.sendStreamFrameTracked(frame, { timeoutMs: 10 });
    const timedFailure = expect(timed).rejects.toThrow("timed out");
    const old = streamRequest(await peer.read()); await timedFailure;
    const controller = new AbortController();
    const cancelled = f.client.sendStreamFrameTracked(frame, { signal: controller.signal });
    const cancelledFailure = expect(cancelled).rejects.toThrow("cancel stream");
    await peer.read(); controller.abort(new Error("cancel stream")); await cancelledFailure;
    const pending = f.client.sendStreamFrameTracked(frame);
    const failed = expect(pending).rejects.toBeInstanceOf(DisconnectedError);
    const disconnected = streamRequest(await peer.read()); peer.disconnect(); await failed;
    const next = await f.next(); expect(loginRequest(await next.read()).protocolVersion).toBe("client-v1alpha5");
    next.send(loginReply("", "0", "next"));
    await vi.waitFor(() => expect(f.client.sessionRef?.sessionId).toBe("next"));
    let done = false;
    const current = f.client.sendStreamFrameTracked(frame).then((result) => { done = true; return result; });
    // 首个业务帧必须是新调用，无自动重放。
    const request = streamRequest(await next.read());
    expect(BigInt(request.requestId)).toBeGreaterThan(BigInt(disconnected.requestId));
    next.send(resultReply(old.requestId)); next.send(resultReply(disconnected.requestId));
    await new Promise((resolve) => setTimeout(resolve, 10)); expect(done).toBe(false);
    next.send(resultReply(request.requestId)); expect(await current).toEqual({ requestId: request.requestId });
  });

  it("stream 回调可等待 tracked 回复而不阻塞 reader，Relay 与专用帧分开", async () => {
    const received: StreamFramePushed[] = []; const completed = createDeferred<void>();
    let client: Client;
    const handler = new class extends NopHandler {
      override async onStreamFrame(value: StreamFramePushed) {
        received.push(value);
        try { await client.sendStreamFrameTracked({ ...frame, kind: StreamFrameKind.Ack }); completed.resolve(); }
        catch (error) { completed.reject(error); }
      }
    }();
    const f = await fixture(mode, { handler }); client = f.client; client.relay();
    const { peer } = await f.connect();
    peer.send(proto.ServerEnvelope.create({ body: { oneofKind: "streamFrame", streamFrame: {
      sender: target, recipient: user, sourceSession: session, streamId: frame.streamId,
      kind: frame.kind, epoch: frame.epoch, offset: frame.offset, window: frame.window, payload: frame.payload
    } } }));
    const ack = streamRequest(await peer.read()); expect(ack.kind).toBe(StreamFrameKind.Ack);
    peer.send(resultReply(ack.requestId)); await completed.promise;
    expect(received[0]).toMatchObject({ sender: target, recipient: user, sourceSession: session,
      epoch: frame.epoch, offset: frame.offset, window: frame.window, payload: frame.payload });
    await expect(client.sendStreamFrame({ ...frame, streamId: new Uint8Array(15) })).rejects.toThrow("16 bytes");
    await expect(client.sendStreamFrame({ ...frame, epoch: "18446744073709551616" })).rejects.toThrow("uint64");
  });

  it("trace 可选并可读，持久消息 ACK 和重连 seen 保留 recipient", async () => {
    const store = new MemoryCursorStore();
    store.saveCursor({ nodeId: "1", seq: "1" }); // 旧游标没有 recipient。
    const f = await fixture(mode, { cursorStore: store, reconnect: true }); const { peer } = await f.connect();
    const sending = f.client.sendMessage(target, new Uint8Array([1]), { traceRequested: true, syncMode: "no_sync" });
    const req = await peer.read(); if (req.body.oneofKind !== "sendMessage") throw new Error("send missing");
    expect(req.body.sendMessage).toMatchObject({ traceRequested: true, syncMode: proto.ClientMessageSyncMode.NO_SYNC });
    peer.send(proto.ServerEnvelope.create({ body: { oneofKind: "sendMessageResponse", sendMessageResponse: {
      requestId: req.body.sendMessage.requestId, traceId: "trace-persistent", body: { oneofKind: "message",
        message: proto.Message.create({ recipient: target, nodeId: "1", seq: "1", body: new Uint8Array([1]) }) }
    } } }));
    const ack = await peer.read(); expect(ack.body.oneofKind === "ackMessage" && ack.body.ackMessage.cursor?.recipient).toEqual(target);
    expect((await sending).traceId).toBe("trace-persistent");
    const packet = f.client.sendPacket(target, new Uint8Array([1]), DeliveryMode.BestEffort, { traceRequested: true });
    const packetReq = await peer.read(); if (packetReq.body.oneofKind !== "sendMessage") throw new Error("send missing");
    expect(packetReq.body.sendMessage.traceRequested).toBe(true);
    peer.send(proto.ServerEnvelope.create({ body: { oneofKind: "sendMessageResponse", sendMessageResponse: {
      requestId: packetReq.body.sendMessage.requestId, traceId: "trace-transient", body: { oneofKind: "transientAccepted",
        transientAccepted: proto.TransientAccepted.create({ packetId: "18446744073709551615" }) }
    } } }));
    expect(await packet).toMatchObject({ packetId: "18446744073709551615", traceId: "trace-transient" });
    peer.send(proto.ServerEnvelope.create({ body: { oneofKind: "messagePushed", messagePushed: {
      message: proto.Message.create({ recipient: user, nodeId: "1", seq: "1", body: new Uint8Array([2]) })
    } } }));
    await peer.read(); expect(store.loadSeenMessages()).toHaveLength(3);
    peer.disconnect(); const next = await f.next();
    expect(loginRequest(await next.read()).seenMessages).toEqual(store.loadSeenMessages());
    next.send(loginReply());
  });

  it("服务端允许的当前用户选择器可省略，频道 owner 和非法半空引用仍需校验", async () => {
    const f = await fixture(mode); const { peer } = await f.connect();
    const calls: Array<[() => Promise<unknown>, string, string]> = [
      [() => f.client.getUser(), "getUser", "user"],
      [() => f.client.listMessages(), "listMessages", "user"],
      [() => f.client.getUserMetadata(undefined, "prefs.a"), "getUserMetadata", "owner"],
      [() => f.client.upsertUserMetadata(undefined, "prefs.a", { value: new Uint8Array() }), "upsertUserMetadata", "owner"],
      [() => f.client.deleteUserMetadata(undefined, "prefs.a"), "deleteUserMetadata", "owner"],
      [() => f.client.scanUserMetadata(), "scanUserMetadata", "owner"],
      [() => f.client.listAttachments(), "listUserAttachments", "owner"],
      [() => f.client.subscribeChannel(undefined, target), "upsertUserAttachment", "owner"],
      [() => f.client.unsubscribeChannel(undefined, target), "deleteUserAttachment", "owner"],
      [() => f.client.blockUser(undefined, target), "upsertUserAttachment", "owner"]
    ];
    for (const [call, kind, field] of calls) {
      const pending = call(); const failed = expect(pending).rejects.toMatchObject({ code: "not_found" });
      const request = await peer.read(); expect(request.body.oneofKind).toBe(kind);
      const body = (request.body as unknown as Record<string, Record<string, unknown>>)[kind]!;
      expect(body[field]).toEqual({ nodeId: "0", userId: "0" }); peer.send(errorReply(String(body.requestId))); await failed;
    }
    await expect(f.client.upsertAttachment(undefined, target, "channel_manager")).rejects.toThrow("owner");
    await expect(f.client.listAttachments({ nodeId: "0", userId: "0" }, "channel_writer")).rejects.toThrow("owner");
    await expect(f.client.getUser({ nodeId: "0", userId: "2" })).rejects.toThrow("nodeId");
    // 不在服务端自作用兼容注释中的管理操作仍要求明确目标。
    await expect(f.client.deleteUser({ nodeId: "0", userId: "0" })).rejects.toThrow("nodeId");
  });
});

describe("recipient cursor", () => {
  it("同 node/seq 不同 recipient 和旧游标独立存储，映射与深拷贝不丢字段", () => {
    const store = new MemoryCursorStore();
    const cursors = [{ nodeId: "1", seq: "2", recipient: user }, { nodeId: "1", seq: "2", recipient: target }, { nodeId: "1", seq: "2" }];
    for (const cursor of cursors) {
      store.saveCursor(cursor); store.saveCursor(cursor);
      expect(cursorFromProto(cursorToProto(cursor))).toEqual(cursor);
    }
    expect(store.loadSeenMessages()).toEqual(cursors);
    store.loadSeenMessages()[0]!.recipient!.userId = "999";
    expect(store.loadSeenMessages()).toEqual(cursors);
    for (const cursor of cursors) expect(store.hasCursor(cursor)).toBe(true);
    for (const [index, cursor] of cursors.entries()) {
      if (cursor.recipient == null) continue;
      store.saveMessage({ ...cursor, recipient: cursor.recipient, sender: user,
        body: new Uint8Array([index]), createdAtHlc: "", traceId: `trace-${index}` });
    }
    expect(store.message(cursors[0]!)?.body).toEqual(new Uint8Array([0]));
    expect(store.message(cursors[1]!)?.body).toEqual(new Uint8Array([1]));
    expect(store.message(cursors[0]!)?.traceId).toBe("trace-0");
    expect(store.message(cursors[2]!)?.body).toHaveLength(0);
  });
});
