import { authFetch } from "../auth.js";
import { fmtLimitBytes } from "../api.js";
import { loadLang } from "../i18n.js";

// 原生下载支持普通局域网 HTTP，文件内容由浏览器下载器直接落盘。
function submitDownload(id: string, ticket: string): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.name = "backup-" + id;
  frame.hidden = true;
  const form = document.createElement("form");
  form.target = frame.name;
  form.method = "POST";
  form.action = "/api/data/export/download";
  for (const [name, value] of Object.entries({ id, ticket })) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(frame, form);
  form.submit();
  form.remove();
  return frame;
}

export async function exportData(): Promise<Record<string, unknown>> {
  const zh = loadLang() === "zh";
  const panel = document.createElement("dialog");
  panel.className = "manual-copy";
  const status = document.createElement("p");
  const cancel = document.createElement("button");
  status.textContent = zh ? "正在准备备份…" : "Preparing backup…";
  cancel.textContent = zh ? "取消" : "Cancel";
  panel.append(status, cancel);
  const controller = new AbortController();
  const { signal } = controller;
  let frame: HTMLIFrameElement | undefined;
  let id: string | undefined;
  let completed = false;
  cancel.onclick = panel.oncancel = () => { controller.abort(); panel.close(); };
  try {
    const picker = (window as Window & {
      showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
    }).showSaveFilePicker;
    const handle = picker && navigator.userActivation?.isActive
      ? await picker.call(window, { suggestedName: "filesyncEX-backup.zip" }) : undefined;
    document.body.append(panel);
    panel.showModal();
    const start = await authFetch("/api/data/export/start", { method: "POST", signal });
    if (!start.ok) throw Error(zh ? "暂时无法开始备份" : "Backup unavailable");
    const job: { id: string; ticket: string; name: string } = await start.json();
    id = job.id;
    let streamError: unknown;
    const save = async () => {
      if (!handle) {
        frame = submitDownload(job.id, job.ticket);
        return;
      }
      const response = await fetch("/api/data/export/download", { method: "POST", signal, body: new URLSearchParams({ id: job.id, ticket: job.ticket }) });
      if (!response.ok || !response.body) throw Error("HTTP " + response.status);
      await response.body.pipeTo(await handle.createWritable(), { signal });
    };
    const transfer = save().catch(error => { streamError = error; });
    while (true) {
      signal.throwIfAborted();
      if (streamError) throw streamError;
      const response = await authFetch("/api/data/export/status/" + id, { signal, cache: "no-store" });
      if (!response.ok) throw Error("HTTP " + response.status);
      const state = await response.json();
      if (state.phase === "done") break;
      if (state.phase === "failed" || state.phase === "cancelled") throw Error(state.error ?? state.phase);
      if (state.phase === "files") status.textContent = (zh ? "正在准备附件 " : "Preparing files ") + state.done + "/" + state.total;
      if (state.phase === "download") status.textContent = (zh ? "已传输 " : "Transferred ") + fmtLimitBytes(state.bytes);
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    await transfer;
    if (streamError) throw streamError;
    completed = true;
    return { ok: true, name: handle?.name ?? job.name };
  } catch (error) {
    controller.abort();
    if (id) void authFetch("/api/data/export/" + id, { method: "DELETE" }).catch(() => undefined);
    return { ok: false, error: String(error) };
  } finally {
    panel.remove();
    if (completed) setTimeout(() => frame?.remove(), 5000);
    else frame?.remove();
  }
}
