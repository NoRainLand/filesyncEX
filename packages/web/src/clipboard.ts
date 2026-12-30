/** 浏览器可能只在 items 中提供截图，需要在粘贴事件结束前取出。 */
export function pastedFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  if (files.length) return files;
  for (const item of Array.from(data.items)) {
    const file = item.kind === "file" && item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

export async function droppedImage(data: DataTransfer): Promise<File | undefined> {
  const fragment = document.createElement("template");
  fragment.innerHTML = data.getData("text/html");
  const source = fragment.content.querySelector("img")?.getAttribute("src")
    ?? data.getData("text/uri-list").split(/\r?\n/).find(line => !line.startsWith("#"));
  if (!source || !/^(https?:|data:image\/|blob:)/i.test(source)) return;
  const response = await fetch(source, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) throw Error();
  const blob = await response.blob();
  const ext = blob.type.split("/")[1]?.split("+")[0] ?? "png";
  return new File([blob], "image." + ext, { type: blob.type });
}

/** 局域网 HTTP 常无异步剪贴板，旧接口必须检查命令返回值。 */
export async function copyToClipboard(text: string, instruction: string, closeLabel: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* 浏览器拒绝时尝试选区复制 */ }
  }
  const field = document.createElement("textarea");
  field.readOnly = true;
  field.value = text;
  field.style.cssText = "position:fixed;left:-9999px;top:0;font-size:16px";
  document.body.append(field);
  try {
    field.select();
    field.setSelectionRange(0, text.length);
    if (document.execCommand("copy")) return true;
  } catch { /* 手动复制 */ }
  finally { field.remove(); }

  const dialog = document.createElement("dialog");
  dialog.className = "manual-copy";
  const label = document.createElement("label");
  label.textContent = instruction;
  field.removeAttribute("style");
  label.append(field);
  const button = document.createElement("button");
  button.textContent = closeLabel;
  button.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.append(label, button);
  document.body.append(dialog);
  dialog.showModal();
  field.focus();
  field.select();
  return false;
}

export function canCopyImage(): boolean {
  return window.isSecureContext && typeof navigator.clipboard?.write === "function" &&
    typeof window.ClipboardItem === "function" && (ClipboardItem.supports?.("image/png") ?? true);
}

/** 在手势回调中立即提交 ClipboardItem，异步准备 PNG 以兼容 Safari。 */
export async function copyImage(url: string): Promise<boolean> {
  if (!canCopyImage()) return false;
  async function png() {
    const response = await fetch(url);
    if (!response.ok) throw Error("Image unavailable");
    const blob = await response.blob();
    if (blob.type === "image/png") return blob;
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      return await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(), "image/png"));
    } finally { bitmap.close(); }
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png() })]);
    return true;
  } catch { return false; }
}
