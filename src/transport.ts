/** 内部实时传输边界；会话、RPC 和持久化语义由 Client 统一处理。 */
export interface Frame {
  readonly data: ArrayBuffer | Blob | Uint8Array;
  readonly isBinary: boolean;
}

export interface Transport {
  isOpen(): boolean;
  read(): Promise<Frame>;
  write(payload: Uint8Array, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
