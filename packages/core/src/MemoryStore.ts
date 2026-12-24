import type { FileMetaT, MsgDataT } from "@filesyncex/protocol";
import { fileKeys, nameSizeKey, type Store, type UploadSession } from "./Store.js";

/**
 * 内存版 Store：跑通业务与测试用。
 * 生产默认用 SqliteStore；两者都实现同一 Store 接口。
 */
export class MemoryStore implements Store {
  private msgs = new Map<string, MsgDataT>();
  private uploads = new Map<string, UploadSession>();
  private chunks = new Map<string, Map<number, string>>();
  private files = new Map<string, FileMetaT>();
  private bySha = new Map<string, FileMetaT>();
  /** name + size → 文件（秒传快速判定，见 Store.getFileByNameSize） */
  private byNameSize = new Map<string, FileMetaT>();
  private fileRefs = new Map<string, number>();
  /** 文件 key → 引用它的消息 id 集合（decrFileRef 幂等依据） */
  private fileRefMsgs = new Map<string, Set<string>>();

  private orphaned = new Map<string, number>();
  private completed = new Map<string, { msg: MsgDataT; at: number }>();
  private removed = new Map<string, number>();
  private ordered: string[] = [];

  private insert(msg: MsgDataT): void {
    if (this.msgs.has(msg.id)) this.erase(msg.id);
    let at = this.ordered.length;
    while (at && this.msgs.get(this.ordered[at - 1]!)!.ts > msg.ts) at--;
    this.ordered.splice(at, 0, msg.id);
    this.msgs.set(msg.id, msg);
  }

  private erase(id: string): void {
    if (this.msgs.delete(id)) this.ordered.splice(this.ordered.indexOf(id), 1);
  }

  commitMessage(msg: MsgDataT, limit: number, uploadId?: string, cover?: FileMetaT): string[] {
    if (this.msgs.has(msg.id)) throw new Error("消息 ID 已存在");
    this.insert(msg);
    if (msg.file?.key) this.indexFile(msg.file.key, msg.file);
    if (cover?.key) this.indexFile(cover.key, cover);
    for (const key of fileKeys(msg)) this.link(key, msg.id);
    if (uploadId) {
      this.completed.set(uploadId, { msg, at: Date.now() });
      this.uploads.delete(uploadId);
      this.chunks.delete(uploadId);
    }
    const dropped = this.ordered.splice(0, Math.max(0, this.ordered.length - limit));
    for (const id of dropped) {
      this.removed.set(id, Date.now());
      const old = this.msgs.get(id)!;
      this.msgs.delete(id);
      for (const key of fileKeys(old)) {
        if (!this.unlink(key, id)) this.orphaned.set(key, Date.now());
      }
    }
    return dropped;
  }

  attachCover(msg: MsgDataT, cover: FileMetaT): boolean {
    const current = this.msgs.get(msg.id);
    if (!current?.file || current.file.cover || !cover.key) return false;
    this.indexFile(cover.key, cover);
    this.link(cover.key, msg.id);
    this.msgs.set(msg.id, msg);
    return true;
  }

  deleteMessage(id: string): string[] | undefined {
    const msg = this.msgs.get(id);
    if (!msg) return;
    this.removed.set(id, Date.now());
    this.erase(id);
    const unused = fileKeys(msg).filter(key => !this.unlink(key, id));
    for (const key of unused) this.dropFile(key);
    return unused;
  }

  wasRemoved(id: string): boolean { return this.removed.has(id); }

  isReferenced(key: string): boolean {
    return !!this.fileRefMsgs.get(key)?.size;
  }

  takeOrphans(before: number, maxBytes: number, protectedKeys: Set<string>): string[] {
    let total = 0;
    for (const file of this.files.values()) total += file.size ?? 0;
    const removed: string[] = [];
    for (const [key, since] of this.orphaned) {
      if (protectedKeys.has(key) || this.fileRefs.get(key)) continue;
      if (since > before && (!maxBytes || total <= maxBytes)) break;
      total -= this.files.get(key)?.size ?? 0;
      this.dropFile(key);
      removed.push(key);
    }
    return removed;
  }

  completedMessage(id: string): MsgDataT | undefined { return this.completed.get(id)?.msg; }
  expireCompleted(before: number): void {
    for (const [id, at] of this.removed) if (at < before) this.removed.delete(id);
    for (const [id, entry] of this.completed) if (entry.at < before) this.completed.delete(id);
  }
  resumeUpload(s: UploadSession): void { this.uploads.set(s.uploadId, s); }

  async init(): Promise<void> {}

  async saveMessage(msg: MsgDataT): Promise<void> { this.insert(msg); }
  async listMessages(limit = 500): Promise<MsgDataT[]> {
    return limit <= 0 ? [] : this.ordered.slice(-limit).map(id => this.msgs.get(id)!);
  }
  async getMessage(id: string): Promise<MsgDataT | undefined> { return this.findMessage(id); }
  findMessage(id: string): MsgDataT | undefined {
    return this.msgs.get(id);
  }
  async updateMessage(id: string, msg: MsgDataT): Promise<void> {
    const current = this.msgs.get(id);
    if (!current) return;
    if (current.ts === msg.ts) this.msgs.set(id, msg);
    else this.insert(msg);
  }
  async removeMessage(id: string): Promise<void> {
    this.erase(id);
  }
  async clearAll(): Promise<void> {
    this.ordered = [];
    this.byNameSize.clear();
    this.orphaned.clear();
    this.completed.clear();
    this.removed.clear();
    this.msgs.clear();
    this.uploads.clear();
    this.chunks.clear();
    this.files.clear();
    this.bySha.clear();
    this.fileRefs.clear();
    this.fileRefMsgs.clear();
  }

  async createUpload(s: UploadSession): Promise<void> {
    this.uploads.set(s.uploadId, s);
    this.chunks.set(s.uploadId, new Map());
  }
  async getUpload(uploadId: string): Promise<UploadSession | undefined> {
    return this.uploads.get(uploadId);
  }
  async listUploads(): Promise<UploadSession[]> {
    return [...this.uploads.values()];
  }
  chunkDigests(uploadId: string): Map<number, string> {
    return new Map(this.chunks.get(uploadId));
  }
  async addUploadChunk(uploadId: string, index: number, digest = ""): Promise<void> {
    this.chunks.get(uploadId)?.set(index, digest);
  }
  async listUploadChunks(uploadId: string): Promise<number[]> {
    return [...(this.chunks.get(uploadId)?.keys() ?? [])].sort((a, b) => a - b);
  }
  async removeUpload(uploadId: string): Promise<void> {
    this.uploads.delete(uploadId);
    this.chunks.delete(uploadId);
  }

  /** 登记物理文件元数据（不涉及引用计数）；已存在返回 false */
  async createFile(key: string, meta: FileMetaT): Promise<boolean> { return this.indexFile(key, meta); }
  private indexFile(key: string, meta: FileMetaT): boolean {
    if (this.files.has(key)) return false;
    this.files.set(key, meta);
    this.fileRefs.set(key, 0);
    if (meta.sha256) this.bySha.set(meta.sha256, meta);
    this.byNameSize.set(nameSizeKey(meta.name, meta.size ?? 0, meta.fp), meta);
    return true;
  }
  async getFileBySha(sha: string): Promise<FileMetaT | undefined> {
    return this.bySha.get(sha);
  }
  /** 按「文件名 + 大小 + 特征值」找已有文件（与 SqliteStore.getFileByNameSize 语义一致） */
  async getFileByNameSize(name: string, size: number, fp?: string): Promise<FileMetaT | undefined> {
    return this.byNameSize.get(nameSizeKey(name, size, fp));
  }
  async getFile(key: string): Promise<FileMetaT | undefined> {
    return this.files.get(key);
  }
  /** 登记「消息 msgId 引用了文件 key」；同一消息重复登记幂等（语义与 SqliteStore 一致） */
  async addFileRef(key: string, msgId: string): Promise<void> { this.link(key, msgId); }
  private link(key: string, msgId: string): void {
    this.orphaned.delete(key);
    const refsForFile = this.fileRefMsgs.get(key) ?? new Set<string>();
    if (refsForFile.has(msgId)) return;
    refsForFile.add(msgId);
    this.fileRefMsgs.set(key, refsForFile);
    this.fileRefs.set(key, (this.fileRefs.get(key) ?? 0) + 1);
  }
  async decrFileRef(key: string, msgId?: string): Promise<number> { return this.unlink(key, msgId); }
  private unlink(key: string, msgId?: string): number {
    const refsForFile = this.fileRefMsgs.get(key);
    const target = msgId ?? [...(refsForFile ?? [])][0];
    if (refsForFile && target && refsForFile.delete(target)) {
      this.fileRefs.set(key, Math.max(0, (this.fileRefs.get(key) ?? 0) - 1));
    }
    return this.fileRefs.get(key) ?? 0;
  }
  async removeFile(key: string): Promise<void> { this.dropFile(key); }
  private dropFile(key: string): void {
    this.orphaned.delete(key);
    const meta = this.files.get(key);
    if (meta?.sha256 && this.bySha.get(meta.sha256) === meta) this.bySha.delete(meta.sha256);
    if (meta) {
      const index = nameSizeKey(meta.name, meta.size ?? 0, meta.fp);
      if (this.byNameSize.get(index) === meta) this.byNameSize.delete(index);
    }
    this.files.delete(key);
    this.fileRefs.delete(key);
    this.fileRefMsgs.delete(key);
  }

  async close(): Promise<void> { await this.clearAll(); }
}
