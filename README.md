# filesyncEX

![img](./img/image.png)

> 基于 Node.js 的**局域网文件 / 文字同步工具**。桌面端开一个 exe，局域网内的任意设备（手机 / 电脑）打开网页即可互传文件与消息，无需互联网、无需安装客户端。

| | |
|---|---|
| 版本 | `7.0.0` |
| 语言 / 运行环境 | TypeScript；**开发请用 Node 24**（见[开发环境要求](#开发环境要求重要)），支持 Windows x64 和 Linux x64 单文件打包 |
| 包管理 | pnpm workspace（5 包 monorepo） |
| 授权 | GPL-2.0-or-later |

---

## 目录

- [功能特性](#功能特性)
- [快速开始](#快速开始)
  - [开发环境要求（重要）](#开发环境要求重要)
- [配置项](#配置项)
- [架构](#架构)
- [运行原理](#运行原理)
  - [启动流程](#启动流程)
  - [消息同步（WebSocket）](#消息同步websocket)
  - [文件上传（HTTP）](#文件上传http)
  - [音频处理](#音频处理)
  - [磁盘卫生与引用计数](#磁盘卫生与引用计数)
- [技术栈与选型理由](#技术栈与选型理由)
- [目录结构](#目录结构)
- [开发](#开发)
  - [常用脚本](#常用脚本)
  - [测试](#测试)
  - [改版本号](#改版本号)
- [打包发布](#打包发布)
  - [Linux 打包说明](#linux-打包说明)
- [安全说明](#安全说明)
- [已知限制](#已知限制)
- [开发笔记](#开发笔记)
- [开源协议](#开源协议)

---

## 功能特性

- **文字 / 代码消息**：WebSocket 实时同步，代码语法高亮，URL 自动转链接。移动端轻触链接打开网页，轻触普通文字不复制。长按可复制全文、删除，长按链接还可单独复制链接。复制优先使用 Clipboard API，其次尝试选区复制，失败时显示可手动复制的文本。
- **文件传输**：图片 / 视频 / 音频 / 任意文件
  - ≤ 直传阈值（默认 8 MiB）：整块一次上传，跳过哈希与分片，几乎无等待
  - 更大的文件：分片上传（**切片按文件大小动态取** 1–8 MiB），支持**断点续传**与**秒传**（前缀筛选后按完整摘要确认）
  - 单文件上限默认 **16 GiB**（可配置），超限文件在**上传前**就被拒（不白算哈希、不消耗流量）
- **音频播放**：浏览器优先播放原文件，失败后回退到服务端转码的 WAV 流（支持拖动 seek），波形图按时间显示音量变化
- **设备身份**：浏览器指纹生成设备 ID，可自定义昵称，按指纹分配彩色头像
- **响应式 UI**：桌面端（拖拽 / 键盘上传）+ 移动端（长按菜单 / 触摸优化 / 底部输入条）双端适配，支持亮/暗主题
- **局域网二维码**：一键扫码打开网页；多网卡机器会列出备用地址
- **数据管理**：一键导出全部数据（消息库 + 文件）为 zip，可查询/开关开机自启，可关闭或清空服务器
- **单文件分发**：`release/filesyncex-<版本>.exe`，带应用图标与版本信息，双击即用

---

## 快速开始

在仓库根目录打开 PowerShell。使用 NVS 时，首次安装 Node.js 24 后，在每个新终端执行 `nvs use 24`。

```powershell
nvs ls
nvs add 24          # 本机尚未安装 24 时执行一次
nvs use 24          # 切换当前终端
node -v             # v24.x
pnpm -v             # 10.15.0
pnpm install --frozen-lockfile
pnpm build
pnpm run start
```

打开终端打印的地址（默认 `http://localhost:4100`）。`pnpm run start` 读取构建产物，修改源码后先执行 `pnpm build`。日常验证可以直接运行服务，发布时再打包。

需要前端热更新时，分别在两个已切换至 Node 24 的终端运行以下命令。

```powershell
# 终端 1，构建服务端及其依赖后启动，修改服务端源码后重新运行
pnpm run dev:server

# 终端 2，启动 Vite，浏览器打开 http://localhost:5173
pnpm run dev:web
```

- `dev:server` 的配置和默认数据目录位于 `packages/server/` 下，`start` 则位于 `packages/shell/` 下。两个入口分别读取各自的 `serverConfig.json` 和 `data/`。
- HTTP 和 WebSocket 共用端口。端口占用时服务端会自动换端口，Vite 的 `/api` 和 `/ws` 代理仍指向预设端口。若 4100 已占用，在两个终端启动前都执行 `$env:FSEX_HTTP_PORT = '4101'`，选择同一个空闲端口。

### 开发环境要求（重要）

- 推荐 Node.js 24 和 pnpm 10.15.0，与 CI 一致。在启用 NVS 的 PowerShell 中执行 `nvs use 24`。如找不到 pnpm，可执行 `npm install -g pnpm@10.15.0`。
- 根 `package.json` 声明 Node.js ≥ 18，打包脚本要求 ≥ 24。Node 24 默认使用内置 `node:sqlite`。旧版 Node 运行服务端时需要可选驱动 `better-sqlite3`。
- SQLite 打开失败时默认停止启动。显式配置 `{"store":"memory"}` 可使用内存存储，设置 `FSEX_ALLOW_MEMORY_STORE=1` 允许数据库初始化失败时回退到内存。内存中的消息在服务退出时丢失。

---

## 配置项

**从 6.x 及更早版本升级时，请先退出旧程序，把 7.0.0 放在原程序所在目录，再首次启动。** 这样可以沿用原来的 `serverConfig.json` 和 `data/`。首次从其他位置启动会使用新程序所在目录。若已启动过，可用下方的 `setSavePath(旧目录, false)` 切回原目录。

从 7.0.0 开始，打包应用按系统用户共享启动记录。再次启动时即使可执行文件换了位置，也会沿用已记录的配置和数据目录。Windows 已开启的 filesyncEX 自启项会在新程序成功启动后更新。启动记录位于 Windows 的 `%LOCALAPPDATA%\filesyncEX\launcher.db` 或 Linux 的 `$XDG_STATE_HOME/filesyncEX/launcher.db`（默认位于 `~/.local/state` 下）。

同一用户重复启动时，保留正在运行的同版或高版本。新版会请求低版本正常退出，传输或备份繁忙时最多等待 30 秒。6.x 及更早版本没有共享启动记录，无法参与跨目录单实例互斥、版本接管和保存目录同步，也无法使用 `NiarApp.setSavePath`。开发环境仍沿用各自的工作目录。

在运行应用的电脑上打开网页，在浏览器控制台执行 `await NiarApp.setSavePath("D:/filesyncEX-data")`。下次启动时会将配置、消息库和附件复制到新的空目录，原目录保留。使用 `await NiarApp.setSavePath("D:/filesyncEX-data", false)` 可直接使用已有目录或从空目录开始。修改保存路径后请重启应用，查看终端的 `[目录]` 提示。

配置文件 `serverConfig.json` 位于当前保存根目录，相对路径以此目录为基准。

```jsonc
{
  "httpPort": 4100,          // HTTP 端口（WS 复用）；0 = 系统分配；被占用会自动向后探测
  "dataDir": "./data",       // 数据目录（数据库 + 上传文件）
  "uploadDir": "./data/uploads",
  "webDir": "../web/dist",   // 前端静态资源目录（exe 打包时由 shell 注入）
  "autoCleanup": false,       // 开启后定期回收历史裁剪产生的无引用附件
  "orphanFileRetentionDays": 30, // 自最后一条引用被裁剪起计算
  "maxStorageSize": 0,        // 已索引文件容量软上限（字节），0 表示不限
  "historyLimit": 500,       // 消息历史保留条数（超出裁剪；附件不随裁剪删除，见下）

  // ---- 上传限制（都会通过 /api/health 的 limits 下发给客户端）----
  "maxFileSize": 17179869184,   // 单文件上限，默认 16 GiB；0 = 不限制
  "directUpload": 8388608,      // ≤ 该值整块直传，默认 8 MiB（超过 maxFileSize 时自动收敛）
  "chunkSizeMin": 1048576,      // 切片下限，默认 1 MiB
  "chunkSizeMax": 8388608,      // 切片上限，默认 8 MiB（与 min 相同 = 固定切片）

  "store": "sqlite",            // sqlite（默认）| memory（数据不持久化）
  "quiet": false                // 是否静默启动（不打地址 banner）
}
```

**切片大小怎么定**：服务端按文件大小自动取（目标分片数约 4096，取最近的 2 的幂再收敛到上下限），客户端一律按 `init`
返回的 `chunkSize` 切分。默认区间下的抽样：

| 文件大小 | 切片 | 分片数 |
|---|---|---|
| ≤ 4 GiB | 1 MiB | ≤ 4096 |
| 8 GiB | 2 MiB | 4096 |
| 16 GiB | 4 MiB | 4096 |
| ≥ 32 GiB | 8 MiB | ≥ 4096 |

> 旧版配置里的 `chunkSize`（固定切片）会被自动迁移为等值的 `chunkSizeMin`/`chunkSizeMax`，行为不变；
> `directUpload > maxFileSize`、`chunkSizeMin > chunkSizeMax` 都会被自动收敛并打印告警。

其他环境变量：

| 变量 | 作用 |
|---|---|
| `FSEX_HTTP_PORT` | 覆盖 HTTP 端口 |
| `FSEX_ALLOW_MEMORY_STORE=1` | 允许数据库初始化失败时降级内存存储 |
| `FSEX_OUTPUT_DIR` | 指定打包输出目录，默认 `release/` |
| `FSEX_OBFUSCATE=0` | 打包时关闭 esbuild minify 混淆（默认开启） |
| `FSEX_TARGET=linux` | 指定打包目标平台 |

---

## 架构

五包 pnpm monorepo，分层依赖，职责清晰：

```mermaid
flowchart TB
    subgraph 分发层
        Shell[packages/shell<br/>入口 + esbuild + pkg 打 exe]
    end
    subgraph 服务端
        Server[packages/server<br/>Express + ws 传输适配]
        Core[packages/core<br/>同步引擎 + 存储抽象]
        Protocol[packages/protocol<br/>zod 协议 schema 单一来源]
    end
    subgraph 前端
        Web[packages/web<br/>lit Web Components + Vite]
    end

    Web -- WS / HTTP --> Server
    Server --> Core
    Server --> Protocol
    Core --> Protocol
    Shell --> Server
    Core --> Sqlite[(node:sqlite)]
```

| 包 | 职责 |
|---|---|
| `@filesyncex/protocol` | 消息 / 上传 / WS 帧的 **zod schema + TS 类型**（前后端共享的唯一协议来源） |
| `@filesyncex/core` | 纯业务逻辑：同步引擎（SyncEngine）、存储抽象（`Store` 接口：SqliteStore / MemoryStore）、事件总线（EventBus），零框架 |
| `@filesyncex/server` | 传输适配层：Express（HTTP + 分片上传 + 静态资源 + 管理接口鉴权）、ws（WebSocket 广播）、音频解码与转码 |
| `@filesyncex/web` | 前端：lit 组件（`app.ts` + `ui/` 展示层）、Vite 构建，桌面 / 移动端响应式 |
| `@filesyncex/shell` | 可执行入口：启动 banner、esbuild bundle、pkg 打 exe、rcedit 改图标 |

**依赖方向**：`web/server → core → protocol`，`shell → server`。下层不反向依赖上层，保证可替换性（如存储可从 sqlite 切 memory）。

---

## 运行原理

### 启动流程

```
shell main()
  ├─ 打印 FS 3D 字符 logo + 版本 banner
  └─ server.run(config)
      ├─ loadConfig()：读 serverConfig.json + 默认值 + 环境变量（含旧配置迁移/一致性收敛）
      ├─ 单实例锁（dataDir/.instance.lock，崩溃残留自动接管）
      ├─ createStore()：node:sqlite（默认）或内存存储
      ├─ SyncEngine + UploadService（含磁盘卫生 sweeper）
      ├─ 端口探测：被占用则自动切到下一个空闲端口并打印提示
      └─ Express 监听（HTTP + WS 复用同端口 /ws）
```

### 消息同步（WebSocket）

1. 前端打开网页 → 建立 `ws://<host>:<port>/ws`
2. 客户端上报 `hello`（设备身份：指纹 ID / 昵称 / 颜色 / 平台）
3. 服务端回 `welcome`（自身设备 + 历史消息 + 在线设备），随后广播实时帧
4. `send`（文本 / 代码）与 `del`（删除）经服务端校验后广播给所有端；`rename` 改名广播 `renamed` + `peers`
5. 服务端 30s 心跳（ping/pong），失联连接自动清理；前端断线指数退避重连

客户端为文本和代码生成 UUID，收到广播或发送确认后移除待发送记录。断线重连后自动补发，超时可点击重试。浏览器通过 IndexedDB 保存待发消息，重载后按设备和数据版本恢复，有效期 24 小时。重置会更换数据版本。首次加载最近 80 条，长列表按可视范围渲染。浏览历史时点击新消息提示可回到最新位置。

### 文件上传（HTTP）

```mermaid
flowchart LR
    F[选择文件] --> A{大小?}
    A -- 超过 maxFileSize --> X[本地上传前拒绝<br/>提示上限，不发请求]
    A -- ≤ directUpload --> D[POST /api/upload/direct<br/>整块一次上传]
    A -- 更大 --> FP[读文件前 1 MiB 计算特征值]
    FP --> I[POST /api/upload/init<br/>服务端算切片：chunkSize / chunkCount / done]
    I -- 整文件摘要命中 --> S[秒传：直接生成消息]
    I --> C[并发 POST /api/upload/chunk<br/>30s 超时 + 退避重试 4 次]
    C --> CP[POST /api/upload/complete<br/>正在完成上传…<br/>流式组装 + 服务端算 SHA-256 + 广播]
```

- **秒传** 先用文件名、大小和前 1 MiB 的摘要筛选候选。大文件命中候选时，浏览器在 Worker 中分块计算完整 SHA-256，确认一致后复用文件。
- **断点续传** 浏览器保存上传会话 ID，恢复时核对文件修改时间、已传分片摘要和整文件摘要。服务端保留完成记录约 24 小时供重试。
- **进度反馈**：0% 提示「正在准备上传…」；分片传完后（服务端组装校验，大文件 1~5 秒）提示「正在完成上传…」并显示旋转弧。
  消息由 WS 广播回来时**原地替换占位卡**（占位卡与真实卡的尺寸/间距严格对齐），全程无空档闪烁
- **完整性与 key**：整文件 SHA-256 由**服务端**在组装分片时流式算出，作为文件 key 与 `sha256` 元数据。
  续传时浏览器在 Worker 中核验整文件与分片摘要，并显示校验进度。多个文件共享传输额度，移动端最多 2 路，桌面端最多 3 路。等待中的小文件优先。上传卡片支持暂停、继续和取消，刷新后可在 24 小时内重选原文件恢复。
- **剪贴板** 桌面端粘贴图片按 `IMG_COPY_年日月_时分秒` 命名，同秒重名追加 `_2` 等序号。移动端长按图片可预览、复制、下载或删除。
- 下载：`GET /api/file/:key`（引用计数归零自动删除物理文件；下载文件名回退为原始文件名）

接口细节（含管理接口鉴权、`limits` 字段、错误码）见 **[docs/API.md](docs/API.md)**。

### 音频处理

浏览器优先播放原文件。需要转码时，服务端通过 `@audio/decode-*` 解码，`/api/stream/:key` 提供支持 Range 的 16-bit PCM WAV。`/api/peaks/:key` 提供波形数据。

波形分析按块解码，计算 96 段多声道均方根振幅，移动端合并为 32 段。旧消息启动后自动补算。缺少波形时显示进度轨道。整文件转码单独按格式估算 PCM 大小，超过预算时使用浏览器原生播放或下载。相同音频共享解码任务，缓存最多 8 项，内存中的 WAV 合计上限为 128 MiB。单个 WAV 超过 32 MiB 时分块写入临时文件。

### 磁盘卫生与引用计数

- **引用计数**：文件索引（`files` 表）记录 `refs` 与 `file_refs(key, msg_id)`，一条消息对应一次引用；
  删除消息时引用 -1，**归零才物理删除**（同一文件被多条消息共享时不会误删）。启动时会按 `messages` 表全量重算修正旧库。
- **磁盘清理**（启动时 + 每 6h，`UploadService.sweep()`）：回收超过 24h 未完成的分片会话目录、无会话记录的孤儿目录、
  组装中断的 `.tmp-*`、无人引用的孤儿封面/附件（正在上传或被消息引用的受保护）。
- **历史裁剪不删附件**：超出 `historyLimit` 的旧消息被裁掉后，其物理文件保留，默认永久保留。启用 autoCleanup 后按保留期清理，超出容量软上限时优先提前清理最早失去引用的附件，仍有消息引用的文件受保护。

---

## 技术栈与选型理由

| 库 | 用途 | 选择理由 |
|---|---|---|
| **zod (v4)** | 协议 / 配置 schema 校验 | 一个 schema 同时提供 TS 类型（`z.infer`）与运行时校验，前后端共享单一协议来源，杜绝类型漂移；v4 体积更小、校验更快 |
| **lit** | 前端 Web Components | 轻量、无大框架运行时，原生 Web Components 标准，双端响应式 |
| **Vite** | 前端构建 | 启动 / 构建快，天然适配 ESM 与静态资源 |
| **Express** | HTTP 服务 | 成熟稳定，中间件生态好，路由简洁（分片上传 / 静态资源 / 管理接口） |
| **ws** | WebSocket | 轻量高性能，Node 原生风格，配合 Express 复用同端口 |
| **node:sqlite** | 本地存储 | 同步 API 无回调地狱、性能好；封装 `Store` 接口便于替换 |
| **@audio/decode-*** | 音频解码 | 纯 JS/WASM 解码 mp3/flac/opus/vorbis/aac，服务端统一转 WAV，浏览器无需装解码器 |
| **qrcode** | 局域网二维码 | 生成访问地址二维码，扫码即连 |
| **esbuild** | 服务端 bundle（+ 可选混淆） | 把 ESM 源码 bundle 成单文件 CJS（pkg 无法对 ESM/import.meta 生成 bytecode）；打包时用 `--minify` 做轻量混淆 |
| **@yao-pkg/pkg** | 打 exe | 把 Node 应用 + 静态资源打成单文件 Windows exe |
| **rcedit** | 修改 exe 资源 | 设置应用图标 / 版本信息（配合自定义 payload 恢复脚本） |
| **tsx** | 开发运行 | 开发模式直接跑 TS，无需预编译 |

---

## 目录结构

```
packages/
  protocol/    # 协议 schema + 类型（zod）
    src/schema.ts
  core/        # 同步引擎 / 存储抽象 / 事件
    src/{SyncEngine,Store,SqliteStore,MemoryStore,EventBus}.ts
  server/      # Express + ws + 上传 + 音频
    src/
      auth.ts        # 管理端点守卫（令牌 + 来源校验）
      config.ts      # 配置 schema + 动态切片算法 + 旧配置迁移
      upload.ts      # 分片/直传/秒传 + 引用登记 + 磁盘卫生清理
      HttpServer.ts / SocketServer.ts / wave.ts / zip.ts / net.ts
      version.ts     # 版本号唯一来源（打包内联 / 开发读 package.json）
    test/            # 测试（自研进程内 runner + Node 断言）
  web/         # lit 前端（Vite）
    src/
      app.ts / app.css   # 主组件（状态 + 生命周期 + 输入/上传/预览交互）
      api.ts             # HTTP 客户端（分片上传、文件特征值、limits 预检）
      fingerprint.ts     # 文件特征值：前缀筛选和分块完整摘要
      auth.ts            # 管理接口令牌（authFetch）
      device.ts / i18n.ts / ws.ts
      ui/                # 展示层：helpers / icons / prism / lang / messages
    public/            # favicon / 字体 / 夜鹭演示页（直接产出到 dist）
  shell/       # 入口 + 打包
    src/index.ts
    scripts/
      bundle.mjs         # esbuild bundle（内联版本号，参数数组调用避免 shell 引号问题）
      package.mjs        # 完整打包流水线
      fix-icon.mjs       # rcedit 改图标后恢复 pkg payload
fonts/         # 前端字体（打包时同步到 web/public）
docs/          # API 文档 / 原型 / 对话与操作记录
scripts/       # set-version.mjs、export-dsh-chat.mjs
release/       # 打包产物（gitignored）
```

---

## 开发

### 常用脚本

| 命令 | 说明 |
|---|---|
| `pnpm install --frozen-lockfile` | 按锁文件安装依赖 |
| `pnpm run dev:web` | 启动 Vite 热更新和开发代理（默认 5173） |
| `pnpm run dev:server` | 编译 protocol、core、server 并启动服务（默认 4100） |
| `pnpm build` | 构建全部 5 个子包，生成各包的 `dist/` |
| `pnpm test` | 全量构建并运行服务端测试 |
| `pnpm run start` | 通过 shell 运行已构建的服务与网页，首次运行前先执行 `pnpm build` |
| `pnpm run package` | 全量构建并按当前系统生成 Windows 或 Linux x64 产物 |
| `pnpm run package:linux` | 从 Windows 或 Linux 构建 Linux x64 产物 |
| `pnpm run set-version <x.y.z>` | 统一改版本号 |
| `pnpm run release` | 交互式更新版本、提交并推送分支和发布标签 |

### 测试

```bash
pnpm test                                        # 构建 + 服务端测试
# 下列浏览器测试依赖本地忽略的 packages/web/test/mobile.mjs
pnpm --filter @filesyncex/web exec playwright install chromium
pnpm --filter @filesyncex/web test:browser        # 构建后运行浏览器测试
pnpm --filter @filesyncex/server test security   # 只跑文件名含 security 的用例
```

- 用例在 `packages/server/test/`，覆盖：管理端点鉴权（令牌 / 跨站来源 / 导出 zip）、
  **文件引用计数与物理回收**、磁盘卫生清理、sha256 校验、断点续传 / 秒传、**动态切片算法与配置迁移**、版本号唯一来源、多网卡地址探测。
- 运行器是自研的**进程内** runner（`test/run.mjs` + `test/helpers/testkit.mjs`，用法与 vitest 接近：
  `describe / it / before / after / expect`）：不用 `node --test`（会给每个测试文件 spawn 子进程，受限环境直接 EPERM）、
  不用 vitest（依赖 esbuild 子进程加载配置）。依赖 SQLite 的用例在没有可用驱动时会**自动跳过并提示**，其余照常运行。
- CI：`.github/workflows/ci.yml`（Node 24 + pnpm 10.15 + `--frozen-lockfile` + 构建 + 测试）。

### 改版本号

```bash
pnpm run set-version 6.7.4     # 示例，请换成目标版本号
pnpm test                      # 可选：版本号唯一来源用例会校验一致性
```

版本号是**单一来源**（根 `package.json`），脚本只改这 7 处：根 + 5 个子包 `package.json` 的 `version`、README 顶部版本行。
其余全部自动跟随，**不需要额外步骤**：`/api/health`、启动 banner、网页控制台版本号、产物名与 exe 版本信息都会跟随；
`pnpm-lock.yaml` 记录的是 `workspace:*` 链接而非版本号，**改完不用重新 install**。

---



### GitHub Actions 自动发布

在项目根目录运行 `pnpm run release`，按回车接受建议的补丁版本，或输入更高的三段版本号。核对当前分支、待推送提交和文件列表后输入 `y`。脚本会提交已跟踪的修改和已暂存的新文件，同时推送当前分支与版本标签到 `origin`。新文件请先用 `git add` 暂存。推送失败时按提示重试同一标签。

如果提交成功后创建标签或推送失败，按提示运行 `pnpm run release --resume <提交哈希>`。脚本会核对当前提交和版本标签，复用原发布提交。

普通推送 `main` 会运行 CI。发布脚本同时推送分支和标签时，Actions 可能显示两条记录。分支任务确认发布标签指向同一提交后，由 Build and Release 统一执行构建、服务端测试和浏览器回归测试。检查通过后，Windows 和 Linux 都从该提交打包。可在 GitHub → Actions → Build and Release 查看进度。

GitHub 收到 `v6.7.2` 标签后，会自动使用 Node 24 和 pnpm 10.15，运行测试，并行构建 Windows x64 与 Linux x64 产物，最后创建 `filesyncEX v6.7.2` Release 并上传两个文件。标签必须与根 `package.json` 的版本完全一致。

也可以在 GitHub 的 Actions → Build and Release → Run workflow 手动运行，输入已经存在的版本标签，例如 `v6.7.2`。工作流使用仓库默认的 `GITHUB_TOKEN` 上传 Release，不需要额外配置个人令牌。

## 打包发布

`pnpm package` 完整流程：

1. 同步 `fonts/` 并构建全部包。
2. 用 esbuild 合并服务端入口、内联版本号，默认压缩前后端脚本（`FSEX_OBFUSCATE=0` 可关闭）。
3. 用 pkg 打包 Node 24 和静态资源，启用 Brotli。旧版本正在运行时，可用 `FSEX_OUTPUT_DIR` 指定其他输出目录。
4. Windows 下通过 rcedit 设置图标和版本信息，恢复并检查 pkg 数据位置。

**产物**：

- Windows：`release/filesyncex-<版本>.exe`，双击即用
- Linux：`release/filesyncex-<版本>-linux-x64`（ELF，无 `.exe` 后缀）

首次打包某个平台时，pkg 会从 GitHub 下载对应的 Node 基础二进制，默认缓存在 `~/.pkg-cache/`。如果直连超时且 Windows 已配置单一 HTTP 代理，可以在当前 PowerShell 终端中读取系统代理后重试。

```powershell
$proxySettings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
if ($proxySettings.ProxyEnable -and $proxySettings.ProxyServer -match '^[^=; ]+:\d+$') {
    $env:HTTPS_PROXY = "http://$($proxySettings.ProxyServer)"
    $env:NODE_USE_ENV_PROXY = '1'
}
pnpm run package:linux
```

### Linux 打包说明

- Windows PowerShell 和 Linux 终端都可执行 `pnpm run package:linux`。Linux 上也可以直接运行 `pnpm run package`。
- 将产物复制到 Linux x64 主机后，若缺少执行权限，先运行 `chmod +x release/filesyncex-*-linux-x64`。
- Linux 产物为 ELF 二进制，跳过 Windows 图标修补。
- 开机自启接口基于 Windows 注册表（`reg`），在 Linux 上返回「当前平台不支持」（501）；其余功能（上传 / 同步 / 导出 / 下载 / 关闭 / 重置）跨平台一致。

---

## 安全说明

- **本机管理接口已加令牌 + 来源校验**：`/api/sys/*`（关闭 / 清空数据 / 开机自启）、`/api/data/export`（导出全部聊天记录）、
  `/api/app/download`（下载服务器本体）需要 `X-FSEX-Token`（由 `GET /api/auth` 同源下发，每次启动随机生成），
  并拒绝带外部 `Origin` / `Sec-Fetch-Site: cross-site` 的浏览器请求 —— 防止局域网内任意网页跨站关服或清库。
- **业务面仍然无鉴权**（上传 / 下载 / 消息 / 删除均开放，设计如此）：同网段任何人都能收发、下载、删除消息。
  **不要把服务暴露到公网**（无 TLS、无账号体系）。

---

## 已知限制

- **音频转码内存**：解码期间仍需容纳原文件及解码后的 PCM 采样数据。
- **备份下载**：`NiarApp.exportData()` 支持查看进度和取消。支持文件选择器且有用户手势时直接写入磁盘，其他环境通过一次性凭据交给浏览器下载。
- **思源宋体约 6 MB**：`SourceHanSerifCN-Medium.woff2` 是单个体积最大的资源（可子集化或换字体优化）。
- **pkg 首次打包需联网**：离线打包需要事先缓存对应平台和版本的 Node 基础二进制。
- **打包链路对 pkg 内部结构敏感**：`fix-icon.mjs` 依赖 pkg 的 payload 占位符布局，升级 `@yao-pkg/pkg` 后需回归验证；
  旧版打包基准见 [开发笔记](docs/NOTES.md)。
- **压缩 payload 的启动开销**：Brotli 压缩换取体积，运行时首次解压使启动略慢（局域网场景可接受）。
- **历史限制**：消息历史默认只保留 500 条（`historyLimit`），更早的消息会被裁掉（其附件仍留在磁盘上，可开启自动清理）。

---

## 开发笔记

深度细节（踩坑记录、性能实测、设计取舍）按主题归档，避免 README 膨胀：

| 文档 | 内容 |
|---|---|
| **[docs/NOTES.md](docs/NOTES.md)** | 开发笔记：踩过的坑（打包/浏览器/依赖共 15 条）、做过的优化与**实测基准数据**、设计取舍备忘、**Bun compile vs pkg 实测对比** |
| **[PROJECT_LOG.md](PROJECT_LOG.md)** | 项目操作日志：每次改动的动机、实现与验证（时间线） |
| **[docs/API.md](docs/API.md)** | HTTP API 技术文档（端点、协议、鉴权、错误码） |
| **[docs/CHAT_HISTORY.md](docs/CHAT_HISTORY.md)** | 开发对话记录 |

维护时最容易踩的几个点，先看这里：

1. **改前端（CSS/TS）后必须重新构建再验证** —— 否则验的是旧产物（本项目真实踩过一次，得出过错误结论）。
2. **`--define` 之类的参数不要拼 shell 命令行** —— 引号会被 shell 吃掉；用参数数组调用（见 `packages/shell/scripts/bundle.mjs`）。
3. **切片大小是服务端权威**：客户端一律按 `init` 返回的 `chunkSize` 切分，不要自己算。
4. **交付前跑 `pnpm test`**；改动上传/回收相关逻辑时，`packages/server/test/` 里已有对应回归用例。

---

## 开源协议

本项目采用 **GNU General Public License v2.0-or-later**（SPDX: `GPL-2.0-or-later`）授权。

[![License: GPL-2.0-or-later](https://img.shields.io/badge/License-GPL--2.0--or--later-red.svg)](LICENSE.md)

- 你可以自由使用、复制、修改、再分发本项目；但**修改后的衍生作品必须以相同协议开源**。
- 内嵌的音频解码器 `@audio/decode-aac`（GPL-2.0）与本协议完全兼容。
- 完整条款见 [LICENSE.md](LICENSE.md)。

Copyright (C) 2026 NoRainLand
