import { chromium } from "playwright";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { startServer, device } from "../../server/test/helpers/server.mjs";

const browser = await chromium.launch({ executablePath: process.env.FSEX_BROWSER });
const server = await startServer({ store: "memory", config: {
  webDir: fileURLToPath(new URL("../dist/", import.meta.url)), directUpload: 1024,
} });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const text = "资料：https://example.com/doc，下午看。";
  const engine = server.srv.engine;
  for (let i = 0; i < 82; i++) {
    await engine.addMessage({ id: "old" + i, kind: "text", text: "历史消息 " + i, ts: Date.now(), sender: device() });
  }
  for (const [id, content] of [["plain", "普通文字"], ["long", "段落\n".repeat(9)], ["mix", text]]) {
    await engine.addMessage({ id, kind: "text", text: content, ts: Date.now(), sender: device() });
  }
  await page.addInitScript(() => {
    window.opened = [];
    window.open = url => window.opened.push(url);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { throw Error("unsupported"); } } });
    document.execCommand = () => {
      window.copied = document.activeElement.value;
      return !window.rejectCopy;
    };
  });
  await page.goto(server.base);
  const touch = await context.newCDPSession(page);
  async function hold(selector, fraction = 0.5, popup = ".text-actions") {
    const element = page.locator(selector);
    await element.scrollIntoViewIfNeeded();
    const box = await element.boundingBox();
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height * fraction }] });
    await page.waitForTimeout(650);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const menu = page.locator(popup);
    await menu.waitFor();
    const colors = await menu.evaluate(el => {
      const arrow = getComputedStyle(el, "::before");
      return [getComputedStyle(el).backgroundColor, el.classList.contains("above") ? arrow.borderTopColor : arrow.borderBottomColor];
    });
    assert.equal(colors[0], colors[1]);
  }
  async function slowDrag(step, moves) {
    let y = 360;
    const sendTouch = type => touch.send("Input.dispatchTouchEvent", {
      type, touchPoints: type === "touchEnd" ? [] : [{ x: 140, y }],
    });
    await sendTouch("touchStart");
    for (let i = 0; i < moves; i++) {
      y += step;
      await sendTouch("touchMove");
      await page.waitForTimeout(24);
    }
    await page.waitForTimeout(120);
    await sendTouch("touchEnd");
    await page.waitForTimeout(150);
  }
  await page.locator(".logo.connected").waitFor();
  const distanceToBottom = () => page.locator(".list").evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await page.waitForTimeout(350);
  assert.ok(await distanceToBottom() <= 1);
  await slowDrag(1, 40);
  const distance = await distanceToBottom();
  assert.ok(distance > 15 && distance < 48, "slow drag away from latest: " + distance);
  await slowDrag(-2, 34);
  assert.ok(await distanceToBottom() <= 1);
  assert.equal(await page.locator(".del-mask").count(), 0);
  console.log("slow touch scrolling in both directions OK");
  await page.locator(".older").waitFor();
  assert.equal(await page.locator("[data-id=old0]").count(), 0);
  await page.locator(".older").tap();
  await page.locator("[data-id=old0]").waitFor();
  await page.locator(".list").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator("[data-id=plain] .bubble").tap();
  assert.equal(await page.evaluate(() => window.copied), undefined);
  // 长按后直接滑动，或松手后再滑动选中的消息，都应在抬手前退出菜单。
  const plain = "[data-id=plain] .bubble";
  for (const releaseFirst of [false, true]) {
    if (releaseFirst) await hold(plain);
    const box = await page.locator(plain).boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.locator(".text-actions").waitFor();
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 24 }] });
    await page.locator(".del-mask, .del-selected, .text-actions").first().waitFor({ state: "detached" });
    // 停稳再松手，避免惯性滚动吞掉下一次点击。
    await page.waitForTimeout(150);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  await page.locator(".list").evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await distanceToBottom() <= 1);
  await page.locator(".bubble-link").tap();
  await hold(".bubble-link");
  assert.equal(await page.locator(".menu-info").innerText(), "example.com");
  if (process.env.FSEX_MENU_PREVIEW) await page.screenshot({ path: process.env.FSEX_MENU_PREVIEW });
  await page.locator(".copy-link").tap();
  assert.equal(await page.evaluate(() => window.copied), "https://example.com/doc");
  assert.deepEqual(await page.evaluate(() => window.opened), ["https://example.com/doc"]);
  await hold("[data-id=mix] .bubble");
  await page.locator(".text-actions button").first().tap();
  assert.equal(await page.evaluate(() => window.copied), text);
  await page.evaluate(() => {
    window.rejectCopy = true;
    navigator.clipboard.writeText = async value => { window.nativeCopy = value; };
  });
  await hold("[data-id=plain] .bubble");
  await page.locator(".text-actions button").first().tap();
  assert.equal(await page.evaluate(() => window.nativeCopy), "普通文字");
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error("denied"); }; });
  await hold("[data-id=plain] .bubble");
  await page.locator(".text-actions button").first().tap();
  assert.equal(await page.locator(".manual-copy textarea").inputValue(), "普通文字");
  await page.locator(".manual-copy button").tap();
  await page.locator("[data-id=long] .expand").tap();
  await page.locator(".bubble.expanded").waitFor();
  const desktop = await browser.newPage();
  // 先打开二维码，模拟局域网地址晚于二维码返回。
  let releaseHealth;
  const pendingHealth = new Promise(resolve => { releaseHealth = resolve; });
  await desktop.route("**/api/health", async route => {
    await pendingHealth;
    await route.fulfill({ json: { lanIp: "192.0.2.10", port: 8080 } });
  });
  await desktop.goto(server.base);
  await desktop.locator(".logo.connected").waitFor();
  await desktop.locator("header .iconbtn").first().click();
  const qr = desktop.locator(".qrbox img");
  const initialQr = await qr.getAttribute("src");
  releaseHealth();
  await desktop.getByText("192.0.2.10:8080", { exact: false }).waitFor();
  await desktop.waitForFunction(src => {
    const image = document.querySelector("filesync-app").shadowRoot.querySelector(".qrbox img");
    return image && image.src !== src;
  }, initialQr);
  await desktop.unroute("**/api/health");
  await desktop.keyboard.press("Escape");
  const hasFocus = locator => locator.evaluate(el => el.getRootNode().activeElement === el);
  const settings = desktop.locator(".logo");
  await settings.press("Enter");
  assert.ok(await hasFocus(desktop.locator(".panel .ptitle")));
  for (const copy of await desktop.locator(".settings .address .copy-value").all()) {
    await desktop.keyboard.press("Tab");
    assert.ok(await hasFocus(copy));
  }
  await desktop.keyboard.press("Tab");
  assert.ok(await hasFocus(desktop.locator(".settings .field")));
  await desktop.keyboard.press("Escape");
  assert.ok(await hasFocus(settings));
  const input = page.locator("footer input.input");
  await input.fill("sync-check");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await input.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(await input.inputValue(), "sync-check");
  await page.locator("footer .sendbtn").tap();
  await desktop.getByText("sync-check", { exact: true }).waitFor();
  async function checkSide(message, side) {
    const layout = await message.evaluate(row => {
      const bounds = row.getBoundingClientRect();
      const avatar = row.querySelector(".avatar").getBoundingClientRect();
      const card = row.querySelector(".card").getBoundingClientRect();
      const name = row.querySelector(".who").getBoundingClientRect();
      const right = avatar.left >= card.right;
      const inset = avatar.width + parseFloat(getComputedStyle(row).columnGap);
      return {
        side: right ? "right" : "left",
        atEdge: Math.abs(right ? bounds.right - avatar.right : bounds.left - avatar.left) < 1,
        aligned: Math.abs(right ? card.right - name.right : card.left - name.left) < 1,
        fits: card.width <= 640 && card.left >= bounds.left + inset && card.right <= bounds.right - inset,
      };
    });
    assert.deepEqual(layout, { side, atEdge: true, aligned: true, fits: true });
  }
  await checkSide(page.locator(".msg").filter({ hasText: "sync-check" }), "right");
  await checkSide(desktop.locator(".msg").filter({ hasText: "sync-check" }), "left");
  // 在发送的瞬间模拟链路断开，重连后仅补发一次。
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (JSON.parse(data).type !== "send") return send.call(this, data);
      WebSocket.prototype.send = send;
      this.close();
    };
  });
  await input.fill("offline-message");
  await page.locator("footer .sendbtn").tap();
  await desktop.getByText("offline-message", { exact: true }).waitFor({ timeout: 8000 });
  assert.equal((await engine.listMessages()).filter(m => m.text === "offline-message").length, 1);
  let interrupt = true;
  const parts = [];
  await page.route("**/api/upload/chunk/**", route => {
    const index = Number(route.request().url().split("/").at(-1));
    parts.push(index);
    if (interrupt && index === 1) return route.abort();
    return route.continue();
  });
  await page.locator(".file-input").first().setInputFiles({ name: "three.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(2200000, 7) });
  await page.locator(".upload-ph.retry").waitFor({ timeout: 10000 });
  await checkSide(page.locator(".msg:has(.upload-ph.retry)"), "right");
  interrupt = false;
  parts.length = 0;
  await page.locator(".upload-ph.retry").tap();
  await desktop.locator(".card.file .name").filter({hasText: "three.bin"}).first().waitFor();
  assert.deepEqual(parts, [1]);
  const file = (await engine.listMessages()).find(msg => msg.file?.name === "three.bin").file;
  assert.equal((await fetch(server.base + file.url)).headers.get("content-length"), "2200000");
  await page.locator("header .iconbtn").last().tap();
  await page.locator("filesync-app.dark").waitFor();
  await hold("[data-id=plain] .bubble");
  await page.locator(".text-actions .remove").tap();
  await page.locator(".db-ops .cancel").tap();
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await page.locator(".file-input").first().setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: pixel });
  await desktop.locator(".thumb img").click();
  const preview = desktop.locator(".viewer img.ph");
  await preview.evaluate(img => img.decode());
  assert.ok(await hasFocus(desktop.locator(".viewer .close")));
  await desktop.locator(".viewer .close").click();
  await preview.waitFor({ state: "detached" });
  assert.ok(await hasFocus(desktop.locator(".thumb")));
  const thumb = page.locator(".card.img .thumb");
  await page.bringToFront();
  await page.locator(".card.img.settling").waitFor({ state: "detached" });
  await thumb.scrollIntoViewIfNeeded();
  await page.waitForFunction(el => {
    const rect = el.getBoundingClientRect();
    const root = el.getRootNode();
    return root.elementFromPoint(rect.left + rect.width / 2, rect.top + 10) === el &&
      root.elementFromPoint(rect.right - 20, rect.bottom - 20) === el;
  }, await thumb.elementHandle());
  const downloadButton = page.locator(".card.img .ovl a");
  const [imageDownload] = await Promise.all([page.waitForEvent("download"), downloadButton.tap()]);
  assert.equal(imageDownload.suggestedFilename(), "pixel.png");
  assert.ok(await downloadButton.evaluate(el => el.classList.contains("confirmed")));
  assert.equal(await page.locator(".viewer").count(), 0);
  for (const fraction of [0.1, 0.5, 0.9]) {
    await hold(".card.img .thumb", fraction);
    assert.equal(await page.locator(".menu-info span").textContent(), "pixel.png");
    assert.equal(await page.locator(".text-actions .copy-image").count(), 0);
    assert.equal(await page.locator(".text-actions button").count(), 3);
    await page.locator(".text-actions .remove").tap();
    assert.equal(await page.locator(".viewer").count(), 0);
    await page.locator(".db-ops .cancel").tap();
  }
  await page.evaluate(() => {
    navigator.clipboard.write = async ([item]) => {
      const png = await item.getType("image/png");
      window.copiedImage = png.size;
    };
  });
  await hold(".card.img .thumb");
  await page.locator(".text-actions .copy-image").tap();
  await page.waitForFunction(size => window.copiedImage === size, pixel.length);
  await thumb.tap({ position: { x: 40, y: 20 } });
  await page.locator(".viewer img.ph").evaluate(img => img.decode());
  await page.goBack();
  await page.locator(".viewer").waitFor({ state: "detached" });
  await page.locator(".logo.connected").waitFor();
  await page.goForward();
  await page.locator(".viewer .close").tap();
  await page.waitForFunction(() => !history.state?.filesyncPreview);
  await engine.addMessage({ id: "preview-video", ts: Date.now(), sender: device(), kind: "video",
    file: { name: "sample.mp4", key: "sample.mp4", url: "/api/file/sample.mp4", mime: "video/mp4", size: 1 } });
  await page.locator(".vthumb").tap();
  await page.locator(".viewer video").waitFor();
  await page.goBack();
  await page.locator(".viewer").waitFor({ state: "detached" });
  await page.locator(".logo.connected").waitFor();
  const previous = await context.newPage();
  await previous.goto(server.base + "/api/health");
  await previous.goto(server.base);
  await previous.locator(".vthumb").tap();
  await previous.locator(".viewer video").waitFor();
  await previous.goBack();
  await previous.locator(".logo.connected").waitFor();
  await previous.goBack();
  assert.equal(previous.url(), server.base + "/api/health");
  await previous.close();
  console.log("media back and manual close OK");
  // 使用浏览器剪贴板和键盘快捷键，覆盖图片粘贴、草稿保留和普通文本粘贴。
  await desktop.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await desktop.bringToFront();
  const composer = desktop.locator(".upload input.input");
  await composer.fill("draft");
  await desktop.locator(".upload .bracebtn").click();
  const codeEditor = desktop.locator(".upload textarea");
  await codeEditor.fill("const answer = 42;");
  await codeEditor.press("Shift+Tab");
  const language = desktop.locator(".upload .lang-pick");
  assert.ok(await hasFocus(language));
  await desktop.keyboard.press("Enter");
  await desktop.keyboard.press("Tab");
  assert.ok(await hasFocus(desktop.locator(".upload .lang-list .lang-opt").first()));
  await desktop.keyboard.press("Escape");
  assert.ok(await hasFocus(language));
  assert.equal(await desktop.locator(".upload .lang-list").count(), 0);
  await desktop.keyboard.press("Tab");
  assert.ok(await hasFocus(codeEditor));
  await desktop.keyboard.press("Control+Enter");
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "draft");
  assert.equal(await codeEditor.inputValue(), "");
  await desktop.clock.setFixedTime(await desktop.evaluate(() => new Date(2026, 2, 17, 8, 5, 9).getTime()));
  await composer.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await composer.inputValue(), "draft");
  await desktop.evaluate(async bytes => {
    const png = new Blob([new Uint8Array(bytes)], { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  }, [...pixel]);
  async function pasteAndCheckImage(index) {
    await composer.press("Control+v");
    const image = page.locator(".card.img .thumb img").nth(index);
    await image.waitFor({ state: "attached" });
    // 移动页在后台时 Chromium 可能推迟懒加载，节点出现并不代表图片已加载。
    await page.bringToFront();
    await image.scrollIntoViewIfNeeded();
    const handle = await image.elementHandle();
    await page.waitForFunction(img => img.complete, handle);
    const loaded = await handle.evaluate(img => ({ src: img.currentSrc || img.src, width: img.naturalWidth, height: img.naturalHeight }));
    assert.deepEqual([loaded.width, loaded.height], [1, 1], "粘贴图片尺寸异常：" + loaded.src);
    await handle.evaluate(img => img.decode());
    await handle.dispose();
    await desktop.bringToFront();
  }
  await pasteAndCheckImage(1);
  await checkSide(desktop.locator(".msg:has(.card.img)").first(), "right");
  await checkSide(page.locator(".msg:has(.card.img)").nth(1), "left");
  const desktopSize = desktop.viewportSize();
  await desktop.setViewportSize({ width: 720, height: desktopSize.height });
  await checkSide(desktop.locator(".msg:has(.card.img)").first(), "right");
  await checkSide(desktop.locator(".msg:has(.card.img)").nth(1), "left");
  await desktop.setViewportSize(desktopSize);
  assert.equal(await composer.inputValue(), "draft");
  const images = (await engine.listMessages()).filter(m => m.kind === "image");
  assert.deepEqual(images.map(m => m.file.name), ["pixel.png", "IMG_COPY_20261703_080509.png"]);
  const download = await fetch(server.base + images[1].file.url);
  assert.ok(download.headers.get("content-disposition").includes(images[1].file.name));
  await download.arrayBuffer();
  await pasteAndCheckImage(2);
  assert.equal((await engine.listMessages()).at(-1).file.name, "IMG_COPY_20261703_080509_2.png");
  await desktop.evaluate(() => navigator.clipboard.writeText("paste-text"));
  await composer.selectText();
  await composer.press("Control+v");
  assert.equal(await composer.inputValue(), "paste-text");
  await page.bringToFront();
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (JSON.parse(data).type === "send") { window.held = true; return; }
      return send.call(this, data);
    };
  });
  await input.fill("reload-draft");
  await page.locator("footer .sendbtn").tap();
  await page.waitForFunction(() => window.held);
  await page.reload();
  await desktop.getByText("reload-draft", { exact: true }).waitFor();
  assert.equal((await engine.listMessages()).filter(m => m.text === "reload-draft").length, 1);
  console.log("reload OK");

  await page.unroute("**/api/upload/chunk/**");
  const blocked = [];
  let block = true;
  await page.route("**/api/upload/chunk/**", async route => {
    if (!block) return route.continue();
    blocked.push(route);
  });
  async function selectFiles(names) {
    await page.locator(".file-input").evaluate((el, names) => {
      const dt = new DataTransfer();
      for (const name of names) dt.items.add(new File([new Uint8Array(1200000)], name, { lastModified: 15000 }));
      el.files = dt.files;
      el.dispatchEvent(new Event("change"));
    }, names);
  }
  await page.locator(".logo.connected").waitFor();
  await selectFiles(["one.bin", "two.bin", "three-more.bin"]);
  await page.locator(".task-pause").nth(2).waitFor();
  await page.waitForTimeout(500);
  assert.equal(blocked.length, 2);
  await page.locator(".task-cancel").last().tap();
  await page.locator(".task-pause").first().tap();
  await page.locator(".task-resume").first().waitFor();
  await page.locator(".upload-ph.paused .task-resume").first().waitFor();
  await page.locator(".task-cancel").last().tap();
  block = false;
  for (const route of blocked) await route.abort().catch(() => {});
  await page.reload();
  await page.locator(".task-resume").waitFor();
  await selectFiles(["one.bin"]);
  await desktop.locator(".card.file .name").filter({hasText: "one.bin"}).first().waitFor();
  await page.locator(".task-line").waitFor({ state: "detached" });
  console.log("pause, cancel, queue and resume OK");

  await page.evaluate(() => Object.defineProperty(window, "showSaveFilePicker", { value: undefined }));
  const [backup, result] = await Promise.all([page.waitForEvent("download"), page.evaluate(() => window.NiarApp.exportData())]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await backup.failure(), null);
  console.log("native download OK");
  for (let i = 0; i < 180; i++) await engine.addMessage({ id: "many" + i, ts: Date.now(), sender: device(), kind: "text", text: "row" + i });
  await page.locator("[data-id=many179]").waitFor();
  const list = page.locator(".list");
  await list.evaluate(el => { el.scrollTop = 0; });
  await page.locator(".older").tap();
  await page.waitForTimeout(300);
  assert.ok(await page.locator("[data-row]").count() < 80);
  const top = await list.evaluate(el => el.scrollTop);
  assert.ok(top > 1000, String(top));
  await engine.addMessage({ id: "unread", ts: Date.now(), sender: device(), kind: "text", text: "new" });
  await page.locator(".unread").waitFor();
  assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - top) < 4);
  await page.locator(".unread").tap();
  await page.locator("[data-id=unread]").waitFor();
  console.log("virtual rows OK");
  await engine.addMessage({ id: "sample-code", ts: Date.now(), sender: device(), kind: "code", code: { lang: "ts", content: "const x = 1;" } });
  await page.locator(".card.code .token.keyword").waitFor();
  const codeCard = page.locator(".card.code");
  await codeCard.scrollIntoViewIfNeeded();
  assert.equal(await codeCard.locator(".ops").count(), 0);
  assert.ok(await codeCard.evaluate(card => {
    const root = card.getRootNode();
    return [".lang", ".token.keyword", "pre"].every(selector => {
      const rect = card.querySelector(selector).getBoundingClientRect();
      return root.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === card;
    });
  }));
  await hold(".card.code .lang");
  assert.equal(await page.locator(".viewer").count(), 0);
  await page.locator(".text-actions .copy-code").tap();
  assert.equal(await page.evaluate(() => window.copied), "const x = 1;");
  await hold(".card.code .token.keyword");
  await page.locator(".text-actions .view").tap();
  await page.locator(".viewer .token.keyword").waitFor();
  await page.locator(".viewer .close").tap();
  await codeCard.tap({ position: { x: 12, y: 8 } });
  await page.locator(".viewer .token.keyword").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".viewer").waitFor({ state: "detached" });
  await page.locator("header .iconbtn").first().tap();
  await page.locator(".qrbox img").evaluate(img => img.decode());
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (JSON.parse(data).type === "send") { window.held = true; return; }
      return send.call(this, data);
    };
  });
  await input.fill("must-not-reappear");
  await page.locator("footer .sendbtn").tap();
  await page.waitForFunction(() => window.held);
  await page.goto("about:blank");
  const reset = await server.adminFetch("/api/sys/reset", { method: "POST" });
  assert.equal(reset.status, 200);
  await page.goto(server.base);
  await page.locator(".logo.connected").waitFor();
  await page.waitForTimeout(500);
  assert.equal((await engine.listMessages()).length, 0);
  assert.deepEqual(errors, []);
  console.log("lazy code, QR and offline reset OK");
  // 主测试服务把直传限制设成了 1 KiB，这里按默认配置测试手机直传。
  const direct = await startServer({ store: "memory", config: { webDir: fileURLToPath(new URL("../dist/", import.meta.url)) } });
  try {
    await page.goto(direct.base);
    await page.locator(".logo.connected").waitFor();
    const picker = page.locator(".file-input").first();
    const url = "**/api/upload/direct?**";
    const buffer = Buffer.alloc(3 * 1024 * 1024, 65);
    const activity = { name: "activity.txt", mimeType: "text/plain", buffer };
    await page.route(url, async route => {
      await route.fetch(); // 服务端已保存文件，但客户端没有收到响应。
      await route.abort();
    }, { times: 1 });
    const retry = page.waitForResponse(r => r.url().includes("/api/upload/direct?") && r.ok());
    await picker.setInputFiles(activity);
    await retry;
    await page.locator(".upload-ph").waitFor({ state: "detached" });
    const uploads = async () => (await direct.srv.engine.listMessages()).filter(m => m.file?.name === activity.name);
    assert.equal((await uploads()).length, 1);

    buffer.fill(66);
    await page.route(url, route => route.fulfill({ status: 413 }), { times: 1 });
    const complete = page.waitForResponse(r => r.url().includes("/api/upload/complete/") && r.ok());
    await picker.setInputFiles(activity);
    const { msg } = await (await complete).json();
    const saved = await fetch(new URL(msg.file.url, direct.base));
    assert.ok(buffer.equals(Buffer.from(await saved.arrayBuffer())));
    assert.equal((await uploads()).length, 2);
    assert.deepEqual(errors, []);
    console.log("mobile direct retry and 413 fallback OK");
  } finally {
    await direct.stop();
  }
  console.log("Mobile and desktop checks passed");
} finally {
  await browser.close();
  await server.stop();
}
