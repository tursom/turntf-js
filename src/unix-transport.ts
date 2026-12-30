import type { Socket } from "node:net";
import { ClosedError, ConnectionError, NotConnectedError, ProtocolError } from "./errors";
import type { Frame, Transport } from "./transport";
import { abortReason } from "./utils";

/** 按需消费 paused socket，不建立 data 事件帧队列；慢 handler 会向内核传播背压。 */
export class UnixTransport implements Transport {
  private error: unknown;

  private constructor(private readonly socket: Socket, private readonly maxFrameBytes: number) {
    socket.on("error", (error) => {
      this.error ??= new ConnectionError("read", error);
    });
  }

  static async dial(path: string, maxFrameBytes: number, realtime: boolean, signal: AbortSignal): Promise<UnixTransport> {
    // 仅选择 UDS 时加载 Node 内置模块，保留现有 WebSocket 路径的运行时边界。
    const { createConnection } = await import("node:net");
    if (signal.aborted) throw abortReason(signal);
    const socket = createConnection({ path });
    const transport = new UnixTransport(socket, maxFrameBytes);
    const onAbort = () => { socket.destroy(); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          socket.off("connect", onConnect);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        const onConnect = () => { cleanup(); resolve(); };
        const onError = (error: Error) => { cleanup(); reject(new ConnectionError("dial", error)); };
        const onClose = () => { cleanup(); reject(signal.aborted ? abortReason(signal) : new ConnectionError("dial", "socket closed")); };
        socket.once("connect", onConnect);
        socket.once("error", onError);
        socket.once("close", onClose);
      });
      await transport.writeBytes(Uint8Array.of(0x54, 0x4e, 0x54, 0x46, 1, realtime ? 2 : 1, 0, 0), signal);
      return transport;
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  isOpen(): boolean {
    return this.error == null && !this.socket.destroyed && this.socket.writable;
  }

  async read(): Promise<Frame> {
    try {
      const header = await this.readExact(4, true);
      const length = header.readUInt32BE(0);
      if (length < 1 || length > this.maxFrameBytes) {
        throw new ProtocolError(`invalid UDS frame length: ${length}; limit=${this.maxFrameBytes}`);
      }
      // 只有验证长度之后才分配 payload；拆包与粘包均通过剩余字节数驱动。
      return { data: await this.readExact(length, false), isBinary: true };
    } catch (error) {
      this.error ??= error;
      this.socket.destroy();
      throw error;
    }
  }

  async write(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortReason(signal);
    if (payload.byteLength < 1 || payload.byteLength > this.maxFrameBytes) {
      throw new ProtocolError(`invalid UDS frame length: ${payload.byteLength}; limit=${this.maxFrameBytes}`);
    }
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, payload.byteLength, false);
    try {
      await this.writeBytes(header, signal);
      await this.writeBytes(payload, signal);
    } catch (error) {
      // 部分帧写出后不能复用连接，包括等待 drain 时取消的情况。
      this.error ??= error;
      this.socket.destroy();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.error ??= new ClosedError();
    if (this.socket.closed) return;
    await new Promise<void>((resolve) => {
      this.socket.once("close", resolve);
      this.socket.destroy();
    });
  }

  private async readExact(length: number, header: boolean): Promise<Buffer> {
    const result = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      if (this.error != null) throw this.error;
      const available = Math.min(length - offset, this.socket.readableLength);
      if (available > 0) {
        const chunk = this.socket.read(available) as Buffer;
        chunk.copy(result, offset);
        offset += chunk.length;
        continue;
      }
      if (this.socket.readableEnded || this.socket.destroyed) {
        if (!header || offset > 0) throw new ProtocolError(`truncated UDS ${header ? "header" : "payload"}: ${offset}/${length} bytes`);
        throw new ConnectionError("read", "UDS socket ended");
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.socket.off("readable", wake);
          this.socket.off("end", wake);
          this.socket.off("close", wake);
          this.socket.off("error", wake);
          resolve();
        };
        this.socket.once("readable", wake);
        this.socket.once("end", wake);
        this.socket.once("close", wake);
        this.socket.once("error", wake);
        // read(0) 启动底层读取，内部只预读到 socket highWaterMark。
        this.socket.read(0);
      });
    }
    return result;
  }

  private writeBytes(bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (!this.isOpen()) return Promise.reject(this.error ?? new NotConnectedError());
    return new Promise<void>((resolve, reject) => {
      let written = false;
      let drained = false;
      const cleanup = () => {
        this.socket.off("drain", onDrain);
        this.socket.off("error", onError);
        this.socket.off("close", onClose);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = () => { if (written && drained) { cleanup(); resolve(); } };
      const onDrain = () => { drained = true; finish(); };
      const onError = (error: unknown) => { cleanup(); reject(error); };
      const onClose = () => onError(this.error ?? new ConnectionError("write", "UDS socket closed"));
      const onAbort = () => { onError(abortReason(signal)); this.socket.destroy(); };
      this.socket.once("drain", onDrain);
      this.socket.once("error", onError);
      this.socket.once("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        drained = this.socket.write(bytes, (error) => {
          if (error) { onError(error); return; }
          written = true;
          finish();
        });
      } catch (error) {
        onError(error);
      }
    });
  }
}
