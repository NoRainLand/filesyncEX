import { saveDraft, forgetDraft, restoreDrafts, lifetime, type Outgoing } from "./controllers/outbox.js";
import type { ClientFrameT, ServerFrameT, DeviceInfoT, MsgDataT } from "@filesyncex/protocol";

interface WsHandlers {
  onConnecting?: () => void;
  onOpen?: () => void;
  onReady?: (reconnected: boolean) => void;
  onExpired?: (count: number) => void;
  onRetry?: (remaining: number) => void;
  onExhausted?: () => void;
  onClose?: () => void;
  onWelcome?: (self: DeviceInfoT, msgs: MsgDataT[], peers: DeviceInfoT[], reset: boolean, generation: string) => void;
  onDelivery?: (id: string, state: "sending" | "failed" | "sent" | "expired") => void;
  onAdd?: (msg: MsgDataT) => void;
  /** 消息更新（如补充视频封面） */
  onUpdate?: (msg: MsgDataT) => void;
  onDel?: (id: string) => void;
  onPeers?: (peers: DeviceInfoT[]) => void;
  onRenamed?: (device: DeviceInfoT) => void;
  /** 服务器通知（异常/维护/关闭） */
  onNotice?: (level: string, message: string) => void;
}

const HEARTBEAT_MS = 30_000; // 心跳间隔
const HEARTBEAT_TIMEOUT_MS = 90_000; // 超过该时长未收到 pong 判定失联，强制重连

/** 轻量 WS 客户端：自动重连（指数退避）、帧收发、心跳检测（30s ping / pong 失联重连） */
export class WsClient {
  private ws: WebSocket | null = null;
  private url: string;
  private handlers: WsHandlers;
  private retry = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private maxRetries: number;
  private ready = false;
  private acknowledges = false;
  private generation = "";
  private device = "";
  private pending = new Map<string, Outgoing & { timer?: number }>();
  private queue: ClientFrameT[] = [];
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private lastPong = 0;
  connected = false;

  constructor(url: string, handlers: WsHandlers, autoReconnect: boolean | number = true) {
    this.url = url;
    this.handlers = handlers;
    this.maxRetries = typeof autoReconnect === "number" ? autoReconnect : autoReconnect ? Infinity : 0;
  }

  connect(): void {
    if (this.ws) return;
    clearTimeout(this.timer);
    this.handlers.onConnecting?.();
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      this.disconnected();
      return;
    }
    this.ws = socket;
    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.connected = true;
      this.lastPong = Date.now();
      this.startHeartbeat();
      this.handlers.onOpen?.();
    };
    // 欢迎帧恢复期间按序处理后续广播，避免旧快照覆盖刚到的消息。
    let received = Promise.resolve();
    socket.onmessage = e => {
      received = received.then(() => receive(e)).catch(error => console.error("消息处理失败", error));
    };
    const receive = async (e: MessageEvent) => {
      if (this.ws !== socket) return;
      let frame: ServerFrameT;
      try {
        frame = JSON.parse(String(e.data)) as ServerFrameT;
      } catch {
        return;
      }
      switch (frame.type) {
        case "welcome": {
          const generation = frame.generation ?? "legacy";
          const reset = !!frame.reset || (!!this.generation && this.generation !== generation);
          const saved = await restoreDrafts();
          if (this.ws !== socket) return;
          // 连接建立后仍可能在握手阶段断开，收到欢迎帧再重置重试次数。
          if (!this.ready) {
            this.ready = true;
            this.handlers.onReady?.(this.retry > 0);
            this.retry = 0;
          }
          this.acknowledges = !!frame.ack;
          this.device = frame.self.deviceId;
          this.generation = generation;
          if (reset) {
            for (const item of this.pending.values()) clearTimeout(item.timer);
            this.pending.clear();
            this.queue = [];
          }
          for (const item of saved) {
            const id = item.frame.id;
            if (!id || item.device !== this.device) continue;
            if (item.generation !== generation) {
              void forgetDraft(id);
            } else if (!this.pending.has(id)) this.pending.set(id, item);
          }
          for (const msg of frame.msgs) this.confirm(msg.id);
          let expired = 0;
          for (const [id, item] of this.pending) {
            if (Date.now() - item.created >= lifetime) {
              this.discard(id);
              expired++;
            } else if (!item.generation) {
              item.generation = generation;
              item.device = this.device;
              void saveDraft(item);
            }
          }
          this.handlers.onWelcome?.(frame.self, frame.msgs, frame.peers, reset, generation);
          if (expired) this.handlers.onExpired?.(expired);
          for (const queued of this.queue.splice(0)) this.send(queued);
          for (const id of this.pending.keys()) this.retryMessage(id);
          break;
        }
        case "ack":
          if (frame.ok) this.confirm(frame.id);
          else this.handlers.onDelivery?.(frame.id, "failed");
          break;
        case "add":
          this.confirm(frame.msg.id);
          this.handlers.onAdd?.(frame.msg);
          break;
        case "update":
          this.handlers.onUpdate?.(frame.msg);
          break;
        case "del":
          this.handlers.onDel?.(frame.id);
          break;
        case "peers":
          this.handlers.onPeers?.(frame.peers);
          break;
        case "renamed":
          this.handlers.onRenamed?.(frame.device);
          break;
        case "pong":
          this.lastPong = Date.now();
          break;
        case "notice":
          this.handlers.onNotice?.(frame.level, frame.message);
          break;
        default:
          break;
      }
    };
    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.disconnected();
    };
    socket.onerror = () => {
      if (this.ws === socket) socket.close();
    };
  }

  private disconnected(): void {
    this.connected = false;
    this.stopHeartbeat();
    this.ready = false;
    this.handlers.onClose?.();
    if (this.retry >= this.maxRetries) {
      this.handlers.onExhausted?.();
      return;
    }
    this.handlers.onRetry?.(this.maxRetries - this.retry);
    const delay = Math.min(1000 * 2 ** this.retry, 15000);
    this.retry++;
    this.timer = setTimeout(() => this.connect(), delay);
  }

  /** 心跳：每 30s 发一次 ping；超过 90s 未收到 pong 判定失联，主动关闭触发重连 */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.hbTimer = setInterval(() => {
      if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastPong > HEARTBEAT_TIMEOUT_MS) {
        // 失联：关闭连接，触发自动重连
        try {
          this.ws.close();
        } catch {
          /* noop */
        }
        return;
      }
      try {
        this.ws.send(JSON.stringify({ type: "ping" } satisfies ClientFrameT));
      } catch {
        /* noop */
      }
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
  }

  pendingMessages(sender: DeviceInfoT): MsgDataT[] {
    return Array.from(this.pending, ([id, item]) => ({ ...item.frame.msg, sender, id, ts: item.created }));
  }

  private confirm(id: string): void {
    if (!this.pending.has(id)) return;
    this.discard(id);
    this.handlers.onDelivery?.(id, "sent");
  }

  private discard(id: string): void {
    const item = this.pending.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(id);
    void forgetDraft(id);
  }

  retryMessage(id: string): void {
    const item = this.pending.get(id);
    if (!item) return;
    if (Date.now() - item.created >= lifetime) {
      this.discard(id);
      this.handlers.onDelivery?.(id, "expired");
      this.handlers.onExpired?.(1);
      return;
    }
    clearTimeout(item.timer);
    this.handlers.onDelivery?.(id, "sending");
    item.timer = window.setTimeout(() => this.handlers.onDelivery?.(id, "failed"), 10000);
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(item.frame));
    if (!this.acknowledges) this.confirm(id);
  }

  /** 未连接时缓存，连接后补发（保证 hello 最先） */
  send(frame: ClientFrameT): void {
    if (frame.type === "send" && frame.id) {
      const id = frame.id;
      const entry = { frame, generation: this.generation, device: this.device, created: Date.now() };
      this.pending.set(id, entry);
      this.handlers.onDelivery?.(id, "sending");
      if (this.generation) void saveDraft(entry).then(() => {
        if (this.pending.get(id) === entry) this.retryMessage(id);
      });
      return;
    }
    if (!this.connected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.queue.push(frame);
      return;
    }
    this.ws.send(JSON.stringify(frame));
  }

  close(): void {
    clearTimeout(this.timer);
    this.stopHeartbeat();
    this.connected = false;
    this.ready = false;
    const socket = this.ws;
    this.ws = null;
    socket?.close();
  }

  dispose(): void {
    this.close();
    for (const item of this.pending.values()) clearTimeout(item.timer);
    this.pending.clear();
  }

  forceReconnect(): void {
    this.close();
    this.retry = 0;
    this.connect();
  }
}
