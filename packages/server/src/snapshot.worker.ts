import { parentPort, workerData } from "node:worker_threads";
import type { SqliteLike } from "@filesyncex/core";
import { inspectSnapshot } from "./snapshot.js";

const { DatabaseSync } = process.getBuiltinModule!("node:sqlite") as {
  DatabaseSync: new (file: string, opts?: { readOnly: boolean }) => SqliteLike;
};
const db = new DatabaseSync(workerData.source, { readOnly: true });
try {
  db.prepare("VACUUM INTO ?").run(workerData.dest);
} finally { db.close?.(); }
parentPort!.postMessage(inspectSnapshot(new DatabaseSync(workerData.dest)));
