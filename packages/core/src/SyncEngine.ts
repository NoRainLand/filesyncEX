import type { FileMetaT, DeviceInfoT, MsgDataT } from "@filesyncex/protocol";
import type { Store } from "./Store.js";
import { EventBus } from "./EventBus.js";

export interface EngineOptions {
  /** 消息历史保留条数上限（超出按时间裁剪） */
  historyLimit?: number;
  /** 本机设备信息（server 层注入，welcome 时返回） */
  self?: DeviceInfoT;
}

/**
 * 同步引擎：纯业务，零传输依赖。
 * 负责消息的增删查、历史裁剪、事件发布；设备在线状态由 server 层通过
 * setPeers / renameDevice 喂入，引擎统一向外广播 peers 事件。
 */
export class SyncEngine {
  readonly events = new EventBus();
  private store: Store;
  private limit: number;
  self?: DeviceInfoT;

  constructor(store: Store, opts: EngineOptions = {}) {
    this.store = store;
    this.limit = opts.historyLimit ?? 500;
    if (opts.self) this.self = opts.self;
  }

  /* ---------- 消息 ---------- */

  async init(): Promise<void> {
    await this.store.init();
  }

  /** 新增消息（本地用户发送或本机上传完成）并广播 */
  async addMessage(msg: MsgDataT, uploadId?: string, cover?: FileMetaT): Promise<MsgDataT> {
    const dropped = this.store.commitMessage(msg, this.limit, uploadId, cover);
    for (const id of dropped) this.events.emit("deleted", { id });
    if (dropped.includes(msg.id)) return msg;
    this.events.emit("message", { msg, fromSelf: !!this.self && msg.sender.deviceId === this.self.deviceId });
    return msg;
  }

  async listMessages(limit?: number): Promise<MsgDataT[]> {
    return this.store.listMessages(limit ?? this.limit);
  }

  /** 检查和提交之间不让出事件循环，防止两次发送同时通过查重。 */
  async acceptDraft(msg: MsgDataT): Promise<boolean> {
    const existing = this.store.findMessage(msg.id);
    if (existing) {
      return existing.sender.deviceId === msg.sender.deviceId && existing.kind === msg.kind &&
        existing.text === msg.text && JSON.stringify(existing.code) === JSON.stringify(msg.code);
    }
    if (!this.store.wasRemoved(msg.id)) await this.addMessage(msg);
    return true;
  }

  async getMessage(id: string): Promise<MsgDataT | undefined> {
    return this.store.getMessage(id);
  }

  /** 更新消息（如补充视频封面）并广播 */
  async updateMessage(id: string, msg: MsgDataT): Promise<void> {
    await this.store.updateMessage(id, msg);
    this.events.emit("updated", { msg });
  }

  attachCover(msg: MsgDataT, cover: FileMetaT): boolean {
    if (!this.store.attachCover(msg, cover)) return false;
    this.events.emit("updated", { msg });
    return true;
  }

  async removeMessage(id: string): Promise<void> {
    const keys = this.store.deleteMessage(id);
    if (!keys) return;
    for (const key of keys) this.events.emit("file-gc", { key });
    this.events.emit("deleted", { id });
  }

  /* ---------- 设备（由 server 层调用） ---------- */

  setPeers(peers: DeviceInfoT[]): void {
    this.events.emit("peers", { peers });
  }

  /** 设备改名：返回更新后的设备信息 */
  renameDevice(device: DeviceInfoT, name: string): DeviceInfoT {
    const updated: DeviceInfoT = { ...device, deviceName: name };
    this.self = updated;
    return updated;
  }

  close(): Promise<void> {
    this.events.clear();
    return this.store.close();
  }
}
