import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, it, before, after, expect } from "./helpers/testkit.mjs";
import { startServer, device, openWs, uploadDirect } from "./helpers/server.mjs";

describe("消息确认和缓存回收", () => {
  let server;
  before(async () => { server = await startServer({ store: "memory" }); });
  after(async () => { await server.stop(); });

  it("重复发送、重连、删除后重试都只生成一次消息", async () => {
    const id = randomUUID();
    const frame = { type: "send", id, msg: { kind: "text", text: "same" } };
    const client = await openWs(server);
    client.send({ type: "hello", device: device() });
    client.send(frame);
    client.send(frame);
    expect((await client.waitFor("ack")).ok).toBe(true);
    expect(client.frames.filter(f => f.type === "add" && f.msg.id === id).length).toBe(1);
    client.close();
    const next = await openWs(server);
    next.send({ type: "hello", device: device() });
    await next.waitFor("welcome");
    next.send({ type: "del", id });
    await next.waitFor("del");
    next.send(frame);
    expect((await next.waitFor("ack")).ok).toBe(true);
    expect(await server.srv.engine.getMessage(id)).toBeUndefined();
    next.close();
  });

  it("并发写入与完成操作按会话协调", async () => {
    const service = server.srv.uploads;
    const { uploadId, chunkSize } = (await service.init({ name: "parallel.bin", size: 1048581, device: device() })).res;
    const requests = [service.chunk(uploadId, 0, Buffer.alloc(chunkSize)), service.chunk(uploadId, 1, Buffer.alloc(5))];
    const finish = service.complete(uploadId);
    await Promise.all(requests);
    expect((await finish).ok).toBe(true);
  });

  it("两个音频请求共享结果，回收后不再返回旧缓存", async () => {
    const { toWavBuffer } = await import("../dist/wave.js");
    const wav = toWavBuffer({ channelData: [new Float32Array(8000)], sampleRate: 8000 });
    const up = await uploadDirect(server, "one.wav", wav, "audio/wav");
    const msg = up.json.msg;
    const stream = server.base + "/api/stream/" + msg.file.key;
    const peaks = server.base + "/api/peaks/" + msg.file.key;
    const [a, b] = await Promise.all([fetch(stream, { headers: { Range: "bytes=-16" } }), fetch(peaks)]);
    expect((await a.arrayBuffer()).byteLength).toBe(16);
    expect((await b.json()).dur).toBe(1);
    await server.srv.engine.removeMessage(msg.id);
    expect((await fetch(stream)).status).toBe(404);
    expect((await fetch(peaks)).status).toBe(404);
  });
});

describe("SQLite 备份一致性", () => {
  it("传输期间拒绝重置，传输结束后重置同时清空记录和文件", async () => {
    const server = await startServer();
    try {
      const reset = () => server.adminFetch("/api/sys/reset", { method: "POST" });
      const up = await uploadDirect(server, "active.txt", Buffer.from("data"));
      const key = up.json.msg.file.key;
      server.srv.uploads.requests++;
      try { expect((await reset()).status).toBe(409); }
      finally { server.srv.uploads.requests--; }
      expect(server.srv.uploads.filePath(key)).toBeTruthy();
      expect((await reset()).status).toBe(200);
      expect(server.srv.uploads.filePath(key)).toBe(null);
      expect(await server.srv.engine.listMessages()).toEqual([]);
    } finally { await server.stop(); }
  });

  it("快照中的附件缺失时停止导出并返回错误", async () => {
    const server = await startServer();
    try {
      const up = await uploadDirect(server, "missing.txt", Buffer.from("gone"));
      fs.unlinkSync(server.srv.uploads.filePath(up.json.msg.file.key));
      const response = await server.adminFetch("/api/data/export");
      expect(response.status).toBe(500);
      expect(response.headers.get("content-disposition")).toBe(null);
    } finally { await server.stop(); }
  });
});

describe("可取消备份", () => {
  it("一次性凭据、取消运行中的快照、清理后重新导出", async () => {
    const server = await startServer();
    try {
      const start = () => server.adminFetch("/api/data/export/start", { method: "POST" });
      const job = await (await start()).json();
      const url = server.base + "/api/data/export/download";
      const download = () => fetch(url, { method: "POST", body: new URLSearchParams(job) });
      const first = download().then(r => r.arrayBuffer()).catch(() => undefined);
      for (let i = 0; i < 100 && !server.srv.uploads.exporting; i++) await new Promise(resolve => setTimeout(resolve, 2));
      expect(server.srv.uploads.exporting).toBe(true);
      expect((await server.adminFetch("/api/data/export/" + job.id, { method: "DELETE" })).status).toBe(204);
      await first;
      expect((await download()).status).toBe(403);
      for (let i = 0; i < 100 && server.srv.uploads.exporting; i++) await new Promise(resolve => setTimeout(resolve, 10));
      const second = await server.adminFetch("/api/data/export");
      expect(second.status).toBe(200);
      expect(Buffer.from(await second.arrayBuffer()).includes("filesync.db")).toBe(true);
    } finally { await server.stop(); }
  });
});

describe("音频波形", () => {
  it("无 ID3 的 FF FB MP3 使用 MPEG 解码器补算波形", async () => {
    const server = await startServer({ store: "memory" });
    try {
      // MPEG-1 Layer III，128 kbps、44.1 kHz，无填充的静音帧。
      const frame = Buffer.alloc(417);
      frame.set([0xff, 0xfb, 0x90, 0x00]);
      const audio = Buffer.concat(Array(10).fill(frame));
      const up = await uploadDirect(server, "click.mp3", audio, "audio/mpeg");
      const response = await fetch(server.base + "/api/peaks/" + up.json.msg.file.key);
      expect(response.status).toBe(200);
      const wave = await response.json();
      expect(wave.peaks.length).toBe(96);
      expect(wave.dur > 0.25 && wave.dur < 0.27).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("每段峰值相同也能区分前轻后重和前重后轻", async () => {
    const { computePeaks } = await import("../dist/wave.js");
    const samples = Float32Array.from({ length: 3840 }, (_, i) => {
      if (i % 40 === 0) return 1;
      return i < 1920 ? 0.1 : 0.8;
    });
    const analyze = () => computePeaks({ channelData: [samples], sampleRate: 8000 }).peaks;
    const rising = analyze();
    samples.reverse();
    const falling = analyze();
    expect(rising.length).toBe(96);
    expect(rising[0] < 30 && rising[95] === 100).toBe(true);
    expect(falling[0] === 100 && falling[95] < 30).toBe(true);
  });
});
