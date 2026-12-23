import type { ClientFrameT } from "@filesyncex/protocol";

type Draft = Extract<ClientFrameT, { type: "send" }>;
export interface Outgoing {
  frame: Draft;
  created: number;
  generation: string;
  device: string;
}
export const lifetime = 24 * 60 * 60 * 1000;

// 发送前提交独立记录，标签页之间按消息 ID 合并，存储被禁用时仍可在线发送。
const database = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open("filesync-outbox", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("drafts", { keyPath: "frame.id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(new Error("outbox blocked"));
}).catch(() => undefined);

async function transact<T>(operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await database;
  if (!db) return;
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("drafts", "readwrite");
    const request = operation(tx.objectStore("drafts"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  }).catch(() => undefined);
}

export const saveDraft = (entry: Outgoing) => transact(store => store.put(entry));
export const forgetDraft = (id: string) => transact(store => store.delete(id));
export async function restoreDrafts(): Promise<Outgoing[]> {
  const entries: Outgoing[] = await transact(store => store.getAll()) ?? [];
  return entries.sort((a, b) => a.created - b.created);
}
