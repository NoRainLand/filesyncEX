import type { SqliteLike } from "@filesyncex/core";

export interface SnapshotState {
  messages: number;
  files: { key: string; size: number | null }[];
}

export function inspectSnapshot(snapshot: SqliteLike): SnapshotState {
  try {
    snapshot.exec("DELETE FROM uploads; DELETE FROM chunks;");
    const check = snapshot.prepare("PRAGMA quick_check").get() as { quick_check: string };
    if (check.quick_check !== "ok") throw new Error("备份数据库校验失败");
    const count = snapshot.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
    const files = snapshot.prepare(`
      SELECT key, size FROM files
      UNION ALL
      SELECT DISTINCT key, NULL FROM file_refs WHERE NOT EXISTS (
        SELECT 1 FROM files WHERE files.key = file_refs.key
      )
    `).all() as { key: string; size: number | null }[];
    return { messages: count.n, files };
  } finally { snapshot.close?.(); }
}
