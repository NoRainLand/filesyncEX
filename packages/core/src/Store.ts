import type { FileMetaT, MsgDataT } from "@filesyncex/protocol";

/** 上传会话（分片/断点续传元数据） */
export interface UploadSession {
  uploadId: string;
  name: string;
  size: number;
  mime?: string;
  sha256?: string;
  coverKey?: string;
  firstChunkSha256?: string;
  lastModified?: number;
  /** 客户端预生成的消息 id：组装完成后沿用，便于客户端认领上传占位卡 */
  msgId?: string;
  chunkSize: number;
  chunkCount: number;
  createdAt: number;
  /** 上传者设备身份（文件消息 sender） */
  device?: import("@filesyncex/protocol").DeviceInfoT;
}

/**
 * 存储抽象（Store 接口）。
 * 具体实现：SqliteStore（默认）/ MemoryStore（内存，测试/降级）。
 * server/core 只依赖此接口，不感知底层数据库，从而隔离原生模块在 pkg 打包时的差异。
 */
/**
 * 秒传索引键：文件名 + 大小 + 内容特征值（分隔符是 `\u0001`）。
 *
 * 为什么不用 `\u0000`：Node 内置 `node:sqlite` 绑定字符串时会在第一个 NUL 处**截断**
 * （实测写入 `name\0 123` 读回只有 `name`），索引列与查找键就对不上了，秒传会静默失效。
 * `\u0001`（SOH）同样不可能出现在文件名里，且 SQLite 读写无损。
 *
 * 前缀只筛选候选文件，大文件秒传还需核对完整摘要。
 */
export function nameSizeKey(name: string, size: number, fp?: string): string {
  return `${name}\u0001${size}\u0001${fp ?? ""}`;
}

export function fileKeys(msg: MsgDataT): string[] {
  const keys = new Set<string>();
  if (msg.file?.key) keys.add(msg.file.key);
  const cover = msg.file?.cover?.match(/\/api\/file\/([^/]+)$/)?.[1];
  if (cover) {
    try { keys.add(decodeURIComponent(cover)); } catch { /* 旧数据中的无效 URL */ }
  }
  return [...keys];
}

export interface Store {
  /** 同步提交后才能广播；返回被历史上限裁掉的消息 ID。 */
  commitMessage(msg: MsgDataT, limit: number, uploadId?: string, cover?: FileMetaT): string[];
  attachCover(msg: MsgDataT, cover: FileMetaT): boolean;
  deleteMessage(id: string): string[] | undefined;
  findMessage(id: string): MsgDataT | undefined;
  wasRemoved(id: string): boolean;
  isReferenced(key: string): boolean;
  takeOrphans(before: number, maxBytes: number, protectedKeys: Set<string>): string[];
  completedMessage(uploadId: string): MsgDataT | undefined;
  expireCompleted(before: number): void;
  resumeUpload(session: UploadSession): void;
  init(): Promise<void>;

  /* ----- 消息 ----- */
  saveMessage(msg: MsgDataT): Promise<void>;
  listMessages(limit?: number): Promise<MsgDataT[]>;
  getMessage(id: string): Promise<MsgDataT | undefined>;
  /** 更新已存在的消息（如补充视频封面） */
  updateMessage(id: string, msg: MsgDataT): Promise<void>;
  removeMessage(id: string): Promise<void>;
  /** 清空全部数据（消息/文件索引/上传会话；用于服务器重置） */
  clearAll(): Promise<void>;

  /* ----- 上传会话（断点续传） ----- */
  createUpload(s: UploadSession): Promise<void>;
  getUpload(uploadId: string): Promise<UploadSession | undefined>;
  /** 列出全部上传会话（磁盘卫生清理用：判断会话目录是否已废弃） */
  listUploads(): Promise<UploadSession[]>;
  chunkDigests(uploadId: string): Map<number, string>;
  addUploadChunk(uploadId: string, index: number, digest?: string): Promise<void>;
  listUploadChunks(uploadId: string): Promise<number[]>;
  removeUpload(uploadId: string): Promise<void>;

  /* ----- 文件索引（下载 / 秒传 / 引用计数） ----- */
  /**
   * 登记物理文件元数据（上传落盘后调用）。**不涉及引用计数**。
   * @returns true = 索引里原先没有这个 key（调用方刚写盘的是新文件）；false = 已存在（同内容同名的物理文件已就绪）
   */
  createFile(key: string, meta: FileMetaT): Promise<boolean>;
  getFileBySha(sha: string): Promise<FileMetaT | undefined>;
  /** 查找待核对完整摘要的候选文件。 */
  getFileByNameSize(name: string, size: number, fp?: string): Promise<FileMetaT | undefined>;
  getFile(key: string): Promise<FileMetaT | undefined>;
  /** 登记「消息 msgId 引用了文件 key」（refs+1）；同一 msgId 重复登记不重复计数 */
  addFileRef(key: string, msgId: string): Promise<void>;
  /** 文件引用 -1（并清掉该消息的引用记录），返回剩余引用数（0 = 可删除物理文件） */
  decrFileRef(key: string, msgId?: string): Promise<number>;
  /** 从文件索引删除（refs 归零后调用） */
  removeFile(key: string): Promise<void>;

  close(): Promise<void>;
}
