import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Client, ClosedError, ConnectionError, DeliveryMode, DisconnectedError,
  NopHandler, ProtocolError, ServerError, hashedPassword, proto,
  type ClientOptions, type Message, type Packet
} from "../src/index";
import { createDeferred, type Deferred } from "../src/utils";

const credentials = { nodeId: "4096", userId: "1025", password: hashedPassword("$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234") };
const clients: Client[] = [];
const servers: UnixServer[] = [];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  vi.unstubAllGlobals();
});

function clientFor(server: UnixServer, options: Partial<ClientOptions> = {}): Client {
  const client = new Client({
    baseUrl: "http://127.0.0.1:12345/prefix", unixSocketPath: server.path,
    credentials, reconnect: false, requestTimeoutMs: 1_000, pingIntervalMs: 60_000,
    ...options
  });
  clients.push(client);
  return client;
}

function loginResponse(sessionId = "session-1"): proto.ServerEnvelope {
  return proto.ServerEnvelope.create({ body: { oneofKind: "loginResponse", loginResponse: {
    reconnectToken: "", reconnectTokenExpiresAtUnix: "0",
    protocolVersion: "client-v1alpha5",
    user: proto.User.create({ nodeId: "4096", userId: "1025", username: "alice", role: "user" }),
    sessionRef: { servingNodeId: "4096", sessionId }
  } } });
}

function framed(envelope: proto.ServerEnvelope): Buffer {
  const payload = proto.ServerEnvelope.toBinary(envelope);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

async function authenticated(server: UnixServer, client: Client): Promise<UnixConnection> {
  const connecting = client.connect();
  const conn = await server.next();
  await conn.bytes(8);
  expect((await conn.envelope()).body.oneofKind).toBe("login");
  conn.socket.write(framed(loginResponse()));
  await connecting;
  return conn;
}

describe("原生 Node UDS", () => {
  it.each([false, true])("发送 TNTF v1 mode，登录与乱序 ping，realtime=%s", async (realtimeStream) => {
    const server = await UnixServer.start();
    // UDS 路径不应构造 WebSocket 或走 HTTP Upgrade。
    const ws = vi.fn(() => { throw new Error("unexpected WebSocket fallback"); });
    vi.stubGlobal("WebSocket", ws);
    const fetch = vi.fn<typeof globalThis.fetch>();
    fetch.mockResolvedValue(new Response(JSON.stringify({ token: "http-token" }), { status: 200 }));
    const client = clientFor(server, { realtimeStream, transientOnly: true, fetch });
    const connecting = client.connect();
    const conn = await server.next();
    expect(await conn.bytes(8)).toEqual(Buffer.from([0x54, 0x4e, 0x54, 0x46, 1, realtimeStream ? 2 : 1, 0, 0]));
    const login = await conn.envelope();
    expect(login.body.oneofKind).toBe("login");
    if (login.body.oneofKind !== "login") throw new Error("login missing");
    expect(login.body.login).toMatchObject({
      user: { nodeId: "4096", userId: "1025" }, password: credentials.password.encoded,
      protocolVersion: "client-v1alpha5", transientOnly: true, seenMessages: []
    });
    const response = framed(loginResponse());
    // 头和 payload 的每个字节单独写出，跨 event loop 强制覆盖拆包。
    for (const byte of response) { conn.socket.write(Buffer.from([byte])); await tick(); }
    await connecting;
    expect(client.sessionRef?.sessionId).toBe("session-1");
    const pings = [client.ping(), client.ping()];
    const requests = [await conn.envelope(), await conn.envelope()];
    const replies = requests.reverse().map((request) => {
      if (request.body.oneofKind !== "ping") throw new Error("ping missing");
      return framed(proto.ServerEnvelope.create({ body: { oneofKind: "pong", pong: { requestId: request.body.ping.requestId } } }));
    });
    // 多帧合并成一次 write，按 requestId 解析乱序响应。
    conn.socket.write(Buffer.concat(replies));
    await Promise.all(pings);
    expect(ws).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(client.baseUrl).toBe("http://127.0.0.1:12345/prefix");
    await client.loginWithPassword("4096", "1025", credentials.password);
    expect(String(fetch.mock.calls[0]?.[0])).toBe("http://127.0.0.1:12345/prefix/auth/login");
  });

  it("推送与 sendMessage 响应复用 saveMessage → saveCursor → ack → handler", async () => {
    const server = await UnixServer.start();
    const order: string[] = [];
    const packets: Packet[] = [];
    const handler = new class extends NopHandler {
      override onMessage(message: Message) { order.push(`handler:${message.seq}`); }
      override onPacket(packet: Packet) { packets.push(packet); }
    }();
    const client = clientFor(server, { handler, cursorStore: {
      loadSeenMessages: () => [{ nodeId: "4096", seq: "6" }],
      saveMessage: async (message) => { await tick(); order.push(`message:${message.seq}`); },
      saveCursor: async (cursor) => { await tick(); order.push(`cursor:${cursor.seq}`); }
    } });
    const connecting = client.connect();
    const conn = await server.next();
    await conn.bytes(8);
    const login = await conn.envelope();
    expect(login.body.oneofKind === "login" && login.body.login.seenMessages).toEqual([{ nodeId: "4096", seq: "6" }]);
    conn.socket.write(framed(loginResponse()));
    await connecting;
    const message = proto.Message.create({
      nodeId: "4096", seq: "7", sender: { nodeId: "4096", userId: "1" },
      recipient: { nodeId: "4096", userId: "1025" }, body: new Uint8Array([255, 0])
    });
    conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "messagePushed", messagePushed: { message } } })));
    const ack = await conn.envelope();
    expect(ack.body.oneofKind === "ackMessage" && ack.body.ackMessage.cursor?.seq).toBe("7");
    expect(order.slice(0, 2)).toEqual(["message:7", "cursor:7"]);
    await vi.waitFor(() => expect(order).toContain("handler:7"));
    const sent = client.sendMessage({ nodeId: "4096", userId: "1025" }, new Uint8Array([1]));
    const request = await conn.envelope();
    if (request.body.oneofKind !== "sendMessage") throw new Error("sendMessage missing");
    conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "sendMessageResponse", sendMessageResponse: {
      traceId: "",
      requestId: request.body.sendMessage.requestId, body: { oneofKind: "message", message: { ...message, seq: "8" } }
    } } })));
    expect((await conn.envelope()).body.oneofKind).toBe("ackMessage");
    expect((await sent).seq).toBe("8");
    conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "packetPushed", packetPushed: {
      packet: proto.Packet.create({ sender: message.sender!, body: new Uint8Array([2]), packetId: "9" })
    } } })));
    await vi.waitFor(() => expect(packets).toHaveLength(1));
    expect(order).toEqual(["message:7", "cursor:7", "handler:7", "message:8", "cursor:8", "handler:8"]);
  });

  it("断线清 pending，重连恢复游标且旧响应不能完成新请求", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server, { reconnect: true, initialReconnectDelayMs: 5, maxReconnectDelayMs: 10,
      cursorStore: { loadSeenMessages: () => [{ nodeId: "4096", seq: "7" }], saveMessage() {}, saveCursor() {} }
    });
    const first = await authenticated(server, client);
    const pending = client.ping();
    const failed = expect(pending).rejects.toBeInstanceOf(DisconnectedError);
    const old = await first.envelope();
    first.socket.destroy();
    await failed;
    const second = await server.next();
    expect(await second.bytes(8)).toEqual(Buffer.from([84, 78, 84, 70, 1, 1, 0, 0]));
    const login = await second.envelope();
    expect(login.body.oneofKind === "login" && login.body.login.seenMessages).toEqual([{ nodeId: "4096", seq: "7" }]);
    expect(login.body.oneofKind === "login" && login.body.login.password).toBe(credentials.password.encoded);
    second.socket.write(framed(loginResponse("session-2")));
    await vi.waitFor(() => expect(client.sessionRef?.sessionId).toBe("session-2"));
    let done = false;
    const next = client.ping().then(() => { done = true; });
    const current = await second.envelope();
    if (old.body.oneofKind !== "ping" || current.body.oneofKind !== "ping") throw new Error("ping missing");
    second.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "pong", pong: { requestId: old.body.ping.requestId } } })));
    await tick();
    expect(done).toBe(false);
    second.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "pong", pong: { requestId: current.body.ping.requestId } } })));
    await next;
  });

  it.each([0, 1_048_577, 0xffffffff])("只发送非法长度 %s 即拒绝，不等待 payload", async (length) => {
    const server = await UnixServer.start();
    const client = clientFor(server);
    const connecting = client.connect();
    const rejected = expect(connecting).rejects.toBeInstanceOf(ProtocolError);
    const conn = await server.next();
    await conn.bytes(8); await conn.envelope();
    const header = Buffer.alloc(4); header.writeUInt32BE(length);
    conn.socket.write(header);
    await rejected;
    await vi.waitFor(() => expect(conn.socket.destroyed).toBe(true));
  });

  it("入站等于自定义上限可接收，超过一字节立即断开", async () => {
    const server = await UnixServer.start();
    const packet = proto.ServerEnvelope.create({ body: { oneofKind: "packetPushed", packetPushed: {
      packet: proto.Packet.create({ body: new Uint8Array(1_000).fill(42) })
    } } });
    const frame = framed(packet);
    const delivered = createDeferred<Packet>();
    const disconnected = createDeferred<unknown>();
    const handler = new class extends NopHandler {
      override onPacket(packet: Packet) { delivered.resolve(packet); }
      override onDisconnect(error: unknown) { disconnected.resolve(error); }
    }();
    const client = clientFor(server, { unixMaxFrameBytes: frame.length - 4, handler });
    const conn = await authenticated(server, client);
    conn.socket.write(frame);
    expect((await delivered.promise).body).toEqual(new Uint8Array(1_000).fill(42));
    const header = Buffer.alloc(4); header.writeUInt32BE(frame.length - 3);
    conn.socket.write(header);
    expect(await disconnected.promise).toBeInstanceOf(ProtocolError);
  });

  it.each([Buffer.from([0, 0]), Buffer.from([0, 0, 0, 10, 1, 2])])("半帧 EOF 返回 ProtocolError 并清 pending：%j", async (partial) => {
    const server = await UnixServer.start();
    const disconnected = createDeferred<unknown>();
    const handler = new class extends NopHandler { override onDisconnect(error: unknown) { disconnected.resolve(error); } }();
    const client = clientFor(server, { handler });
    const conn = await authenticated(server, client);
    const ping = client.ping();
    const failed = expect(ping).rejects.toBeInstanceOf(DisconnectedError);
    await conn.envelope();
    conn.socket.end(partial);
    expect(await disconnected.promise).toBeInstanceOf(ProtocolError);
    await failed;
    expect(client.sessionRef).toBeUndefined();
  });

  it("非法 protobuf 关闭当前连接；unauthorized 停止重连", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server, { reconnect: true, initialReconnectDelayMs: 5 });
    const connecting = client.connect();
    const failed = expect(connecting).rejects.toBeInstanceOf(ServerError);
    const conn = await server.next(); await conn.bytes(8); await conn.envelope();
    conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "error", error: { requestId: "0", code: "unauthorized", message: "denied" } } })));
    await failed;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(server.count).toBe(1);
    const other = clientFor(server);
    const invalid = other.connect();
    const invalidFailed = expect(invalid).rejects.toBeInstanceOf(ProtocolError);
    const bad = await server.next(); await bad.bytes(8); await bad.envelope();
    bad.socket.write(Buffer.from([0, 0, 0, 1, 0xff]));
    await invalidFailed;
  });

  it("close 中断登录读与已连接 pending；可重复关闭且不会重连", async () => {
    const server = await UnixServer.start();
    const waiting = clientFor(server, { reconnect: true });
    const connecting = waiting.connect();
    const failed = expect(connecting).rejects.toBeInstanceOf(ClosedError);
    const conn = await server.next(); await conn.bytes(8); await conn.envelope();
    await waiting.close(); await failed;
    const client = clientFor(server, { reconnect: true });
    const ready = await authenticated(server, client);
    const ping = client.ping();
    const pingFailed = expect(ping).rejects.toBeInstanceOf(ClosedError);
    await ready.envelope();
    await client.close(); await client.close(); await pingFailed;
    expect(client.sessionRef).toBeUndefined();
    await expect(client.connect()).rejects.toBeInstanceOf(ClosedError);
    expect(server.count).toBe(2);
  });

  it("取消/超时中断建连或登录，可以显式重新 connect", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server, { reconnect: true });
    const controller = new AbortController();
    const connecting = client.connect({ signal: controller.signal });
    const failed = expect(connecting).rejects.toThrow("cancel login");
    const conn = await server.next(); await conn.bytes(8); await conn.envelope();
    controller.abort(new Error("cancel login"));
    await failed;
    await vi.waitFor(() => expect(conn.socket.destroyed).toBe(true));
    const second = await authenticated(server, client);
    expect(client.sessionRef).toBeDefined();
    second.socket.destroy();
    await client.close();
    const immediate = clientFor(server);
    const attempt = immediate.connect();
    const closed = expect(attempt).rejects.toBeInstanceOf(ClosedError);
    await immediate.close(); await closed;
    const timeout = clientFor(server);
    await expect(timeout.connect({ timeoutMs: 20 })).rejects.toThrow("timed out");
  });

  it("请求取消/超时清 pending，晚到响应不影响后续请求", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server);
    const conn = await authenticated(server, client);
    const controller = new AbortController();
    const cancelled = client.ping({ signal: controller.signal });
    const failed = expect(cancelled).rejects.toThrow("cancel ping");
    const old = await conn.envelope();
    controller.abort(new Error("cancel ping")); await failed;
    await expect(client.ping({ timeoutMs: 10 })).rejects.toThrow("timed out");
    await conn.envelope();
    const next = client.ping(); const request = await conn.envelope();
    for (const env of [old, request]) {
      if (env.body.oneofKind !== "ping") throw new Error("ping missing");
      conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "pong", pong: { requestId: env.body.ping.requestId } } })));
    }
    await next;
  });

  it("预先取消的 connect 不拨号，预先取消的 RPC 不写帧且无悬空 rejection", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server);
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));
    await expect(client.connect({ signal: controller.signal })).rejects.toThrow("already cancelled");
    await tick();
    expect(server.count).toBe(0);
    const conn = await authenticated(server, client);
    await expect(client.ping({ signal: controller.signal })).rejects.toThrow("already cancelled");
    const next = client.ping();
    const request = await conn.envelope();
    if (request.body.oneofKind !== "ping") throw new Error("ping missing");
    expect(request.body.ping.requestId).toBe("2");
    conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "pong", pong: { requestId: "2" } } })));
    await next;
  });

  it("未启用 UDS 时忽略 UDS 参数；启用后校验整数边界，拨号失败不回退", async () => {
    const server = await UnixServer.start();
    for (const unixMaxFrameBytes of [0, -1, 8_388_609, 1.5, NaN, Infinity]) {
      expect(() => clientFor(server, { unixMaxFrameBytes })).toThrow("unixMaxFrameBytes");
      expect(() => clientFor(server, { unixSocketPath: "", unixMaxFrameBytes })).not.toThrow();
      expect(() => new Client({ baseUrl: "http://localhost:12345", credentials, unixMaxFrameBytes })).not.toThrow();
    }
    for (const unixMaxFrameBytes of [1, 8_388_608]) expect(() => clientFor(server, { unixMaxFrameBytes })).not.toThrow();
    const ws = vi.fn(() => { throw new Error("fallback"); }); vi.stubGlobal("WebSocket", ws);
    await expect(clientFor(server, { unixSocketPath: join(server.dir, "missing.sock") }).connect()).rejects.toBeInstanceOf(ConnectionError);
    expect(ws).not.toHaveBeenCalled();
    const tiny = clientFor(server, { unixMaxFrameBytes: 1 });
    await expect(tiny.connect()).rejects.toBeInstanceOf(ProtocolError);
  });

  it.each(["abort", "close"])("写入背压期间 %s 立即完成并关闭部分帧连接", async (action) => {
    const server = await UnixServer.start();
    const client = clientFor(server, { unixMaxFrameBytes: 8_388_608 });
    const conn = await authenticated(server, client);
    // 服务端不再消费字节，6 MiB 超过本地 socket 缓冲，强制 write(false)/drain 路径。
    const controller = new AbortController();
    const sending = client.sendPacket({ nodeId: "4096", userId: "1" }, new Uint8Array(6 * 1_048_576), DeliveryMode.BestEffort,
      { signal: controller.signal, timeoutMs: 2_000 });
    let settled = false;
    void sending.then(() => { settled = true; }, () => { settled = true; });
    const failed = action === "abort" ? expect(sending).rejects.toThrow("cancel write") : expect(sending).rejects.toBeInstanceOf(ClosedError);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    if (action === "abort") controller.abort(new Error("cancel write"));
    else await client.close();
    await failed;
    conn.socket.destroy();
  });

  it("大帧背压恢复后保持并发发送帧顺序；出站超限不会写半帧", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server);
    const conn = await authenticated(server, client);
    await expect(client.sendMessage({ nodeId: "4096", userId: "1" }, new Uint8Array(1_048_576))).rejects.toBeInstanceOf(ProtocolError);
    const sends = [1, 2, 3].map((value) => client.sendPacket({ nodeId: "4096", userId: "1" }, new Uint8Array(512_000).fill(value), DeliveryMode.BestEffort));
    await tick();
    for (const value of [1, 2, 3]) {
      const env = await conn.envelope();
      if (env.body.oneofKind !== "sendMessage") throw new Error("sendMessage missing");
      expect(env.body.sendMessage.body.length).toBe(512_000);
      expect(env.body.sendMessage.body.every((byte) => byte === value)).toBe(true);
      conn.socket.write(framed(proto.ServerEnvelope.create({ body: { oneofKind: "sendMessageResponse", sendMessageResponse: {
        traceId: "",
        requestId: env.body.sendMessage.requestId, body: { oneofKind: "transientAccepted", transientAccepted: proto.TransientAccepted.create({ packetId: String(value) }) }
      } } })));
    }
    await Promise.all(sends);
  });

  it("队列内取消不写出请求，close 同时清理排队和背压中的 RPC", async () => {
    const server = await UnixServer.start();
    const client = clientFor(server, { unixMaxFrameBytes: 8_388_608 });
    const conn = await authenticated(server, client);
    const blocked = client.sendPacket({ nodeId: "4096", userId: "1" }, new Uint8Array(6 * 1_048_576), DeliveryMode.BestEffort);
    const blockedFailed = expect(blocked).rejects.toBeInstanceOf(ClosedError);
    const controller = new AbortController();
    const cancelled = client.ping({ signal: controller.signal });
    const cancelledFailed = expect(cancelled).rejects.toThrow("cancel queued");
    controller.abort(new Error("cancel queued"));
    await cancelledFailed;
    const queued = client.ping();
    const queuedFailed = expect(queued).rejects.toBeInstanceOf(ClosedError);
    await client.close();
    await Promise.all([blockedFailed, queuedFailed]);
    conn.socket.destroy();
  });
});

/** 真实 AF_UNIX listener，fixture 自己按流消费，不依赖 SDK transport 解帧。 */
class UnixServer {
  readonly connections: UnixConnection[] = [];
  readonly waiters: Deferred<UnixConnection>[] = [];
  readonly sockets = new Set<Socket>();
  count = 0;
  private constructor(readonly dir: string, readonly path: string, readonly server: Server) {
    server.on("connection", (socket) => {
      this.count++;
      this.sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => this.sockets.delete(socket));
      const conn = new UnixConnection(socket);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(conn); else this.connections.push(conn);
    });
  }
  static async start(): Promise<UnixServer> {
    const dir = await mkdtemp(join(tmpdir(), "tntf-js-"));
    const server = new UnixServer(dir, join(dir, "c.sock"), createServer());
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.server.once("error", reject);
      server.server.listen(server.path, resolve);
    });
    return server;
  }
  next(): Promise<UnixConnection> {
    const conn = this.connections.shift();
    if (conn) return Promise.resolve(conn);
    const waiter = createDeferred<UnixConnection>(); this.waiters.push(waiter); return waiter.promise;
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }
}

class UnixConnection {
  private readonly reader: AsyncIterator<Buffer>;
  private remaining: Buffer = Buffer.alloc(0);
  constructor(readonly socket: Socket) { this.reader = socket[Symbol.asyncIterator](); }
  async bytes(length: number): Promise<Buffer> {
    const result = Buffer.alloc(length); let offset = 0;
    while (offset < length) {
      if (this.remaining.length === 0) {
        const next = await this.reader.next();
        if (next.done) throw new Error("mock peer EOF");
        this.remaining = next.value;
      }
      const size = Math.min(length - offset, this.remaining.length);
      this.remaining.copy(result, offset, 0, size);
      this.remaining = this.remaining.subarray(size); offset += size;
    }
    return result;
  }
  async envelope(): Promise<proto.ClientEnvelope> {
    const length = (await this.bytes(4)).readUInt32BE(0);
    if (length < 1 || length > 8_388_608) throw new Error(`mock received invalid length ${length}`);
    return proto.ClientEnvelope.fromBinary(await this.bytes(length));
  }
}
