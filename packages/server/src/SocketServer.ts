import type { WebSocketServer, WebSocket } from "ws";
import type { DeviceInfoT, MsgDataT } from "@filesyncex/protocol";
import { parse, ClientFrame, ServerFrame, MsgData } from "@filesyncex/protocol";
import { SyncEngine } from "@filesyncex/core";
import { randomUUID } from "node:crypto";

type Conn = { ws: WebSocket; device?: DeviceInfoT; alive: boolean };

/**
 * WebSocket 传输层：把客户端帧接入 SyncEngine，并把引擎事件广播为服务端帧。
 * 协议见 packages/protocol（ClientFrame / ServerFrame）。
 */
export class SocketServer {
  private engine: SyncEngine;
  private wss: WebSocketServer;
  private conns = new Map<WebSocket, Conn>();
  private offs: (() => void)[] = [];
  private hbTimer: ReturnType<typeof setInterval> | null = null;

  constructor(engine: SyncEngine, wss: WebSocketServer, private generation = randomUUID() as string) {
    this.engine = engine;
    this.wss = wss;

    wss.on("connection", (ws) => this.handleConnection(ws));

    // 引擎事件 → 广播（含发送者，前端按 id 去重实现回显）
    this.offs.push(engine.events.on("message", ({ msg }) => {
      this.broadcast({ type: "add", msg });
    }));
    this.offs.push(engine.events.on("deleted", ({ id }) => this.broadcast({ type: "del", id })));
    this.offs.push(engine.events.on("updated", ({ msg }) => this.broadcast({ type: "update", msg })));
    this.offs.push(engine.events.on("peers", ({ peers }) => this.broadcast({ type: "peers", peers })));

    // 服务器侧心跳：每 30s 检查，超过 2 个周期未响应 pong 的连接判定失联并断开
    this.hbTimer = setInterval(() => {
      let peersChanged = false;
      for (const c of this.conns.values()) {
        if (!c.alive) {
          this.conns.delete(c.ws);
          if (c.device) peersChanged = true;
          try {
            c.ws.terminate();
          } catch {
            /* noop */
          }
          continue;
        }
        c.alive = false;
        try {
          if (c.ws.readyState === c.ws.OPEN) c.ws.ping();
        } catch {
          /* noop */
        }
      }
      if (peersChanged) this.engine.setPeers(this.peerList());
    }, 30_000);
    this.hbTimer.unref?.();
  }

  private handleConnection(ws: WebSocket): void {
    const conn: Conn = { ws, alive: true };
    this.conns.set(ws, conn);

    ws.on("pong", () => {
      const c = this.conns.get(ws);
      if (c) c.alive = true;
    });

    ws.on("message", async (raw) => {
      let frame;
      try {
        frame = parse(ClientFrame, JSON.parse(raw.toString()));
      } catch {
        this.send(ws, { type: "pong" }); // 非法帧静默忽略
        return;
      }
      try {
        await this.onFrame(conn, frame);
      } catch (e) {
        console.error("[ws] 处理帧失败:", e);
      }
    });

    ws.on("close", () => this.handleClose(conn));
    ws.on("error", () => this.handleClose(conn));
  }

  private async onFrame(conn: Conn, frame: import("@filesyncex/protocol").ClientFrameT): Promise<void> {
    switch (frame.type) {
      case "hello": {
        conn.device = frame.device;
        if (!this.engine.self) this.engine.self = frame.device;
        const msgs = await this.engine.listMessages();
        if (!this.conns.has(conn.ws)) return;
        const peers = this.peerList();
        this.send(conn.ws, { type: "welcome", ack: true, generation: this.generation, self: frame.device, msgs, peers });
        this.engine.setPeers(peers);
        break;
      }
      case "send": {
        if (!conn.device) return;
        const id = frame.id ?? randomUUID();
        const msg: MsgDataT = MsgData.parse({ ...frame.msg, id, sender: conn.device, ts: Date.now() });
        try {
          const ok = await this.engine.acceptDraft(msg);
          if (frame.id) this.send(conn.ws, { type: "ack", id, ok });
        } catch (error) {
          if (frame.id) this.send(conn.ws, { type: "ack", id, ok: false });
          throw error;
        }
        break;
      }
      case "del": {
        await this.engine.removeMessage(frame.id);
        break;
      }
      case "rename": {
        if (!conn.device) return;
        const updated = this.engine.renameDevice(conn.device, frame.name);
        conn.device = updated;
        this.engine.setPeers(this.peerList());
        this.broadcast({ type: "renamed", device: updated });
        break;
      }
      case "ping":
        this.send(conn.ws, { type: "pong" });
        break;
    }
  }

  private handleClose(conn: Conn): void {
    if (!this.conns.delete(conn.ws)) return;
    if (conn.device) this.engine.setPeers(this.peerList());
    try {
      conn.ws.close();
    } catch {
      /* noop */
    }
  }

  private peerList(): DeviceInfoT[] {
    const arr: DeviceInfoT[] = [];
    for (const c of this.conns.values()) if (c.device) arr.push(c.device);
    return arr;
  }

  private send(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }

  /** 重置后广播：给所有在线客户端发空 welcome（msgs=[]），前端立即清空消息列表；不关闭连接、不重启 */
  broadcastReset(generation: string = randomUUID()): void {
    this.generation = generation;
    const peers = this.peerList();
    const fallback = { deviceId: "__system__", deviceName: "filesyncEX", color: "#047878", platform: "other" as const };
    for (const c of this.conns.values()) {
      if (c.ws.readyState === c.ws.OPEN) {
        this.send(c.ws, { type: "welcome", ack: true, generation: this.generation, reset: true, self: c.device ?? this.engine.self ?? fallback, msgs: [], peers });
      }
    }
  }

  private broadcast(frame: ServerFrame): void {
    const data = JSON.stringify(frame);
    for (const c of this.conns.values()) {
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    }
  }

  /** 向所有在线客户端广播通知（异常/维护/关闭等），前端弹不可关闭大窗 */
  broadcastNotice(level: "info" | "warn" | "error" | "maintenance" | "shutdown", message: string): void {
    this.broadcast({ type: "notice", level, message });
  }

  close(): void {
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.offs.forEach((off) => off());
    // 强制断开所有客户端，立即释放底层 socket（否则 httpServer.close() 会等待连接结束而挂起，服务器无法退出，
    // 前端 WS 保持连接 → connState 不变 → logo/设置连接状态不更新）。terminate() 立即销毁连接（前端 onclose 同样触发）。
    for (const c of this.conns.values()) {
      try {
        c.ws.terminate();
      } catch {
        /* noop */
      }
    }
    this.conns.clear();
    this.wss.close();
  }
}
