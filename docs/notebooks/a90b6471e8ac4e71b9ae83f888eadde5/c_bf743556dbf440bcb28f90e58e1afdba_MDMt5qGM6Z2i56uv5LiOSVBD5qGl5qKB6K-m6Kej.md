# 03 · Electron 桌面端与 IPC 接口桥梁 (`electron/`)

如果说 `src/` 是网页，那么 **`electron/`** 就是包在网页外面的**桌面操作系统管家**。主进程拥有 Node.js 能力，负责协调文件、后台程序和桌面窗口；渲染进程通过受控接口请求这些能力。

---

## 1. 为什么需要 `preload.cjs`？（IPC 安全隔离）

新手常问："为什么不在 React 里直接 `require('fs')` 读写文件？"
因为网页里可能加载外部内容或脚本，如果网页直接拥有 Node.js 权限，一旦遇到 XSS 漏洞就会危害整个电脑。
Electron 的标准安全架构是**三层隔离**：
1. **渲染进程 (`src/`)**：在沙箱中运行界面，不能直接使用 Node.js 读写硬盘，但可以请求预加载层允许的操作。
2. **预加载脚本 (`electron/preload.cjs`)**：唯一的"安检窗口"。它通过 `contextBridge.exposeInMainWorld('desktop', { ... })` 只把允许的功能暴露给网页的 `window.desktop` 对象。
3. **主进程 (`electron/main.cjs`)**：真正干活的后端大脑，监听 `ipcMain.handle(...)` 并执行实际操作。

---

## 2. `electron/` 核心文件地图

### 2.1 窗口与桌宠界面
- `electron/main.cjs`：程序总入口，负责创建主窗口、托盘图标、全局快捷键以及协调各模块。
- `electron/companion-view/`：桌面宠物（透明无边框小窗）的专属页面和动画逻辑。
- `electron/camera-preview-view/`：摄像头画面预览小窗。
- `electron/window-bounds-transition.cjs`：窗口大小/位置切换时的平滑过渡动画。
- `src/ui/desktop-model-scale.mjs`：桌宠 3D 模型尺寸计算，配套测试位于 `tests/desktop-model-scale.test.cjs`。

### 2.2 `window.desktop` 暴露的主要本地接口 (`electron/preload.cjs`)
在前端 React 代码里，你会经常看到 `window.desktop.xxx()`，它们对应的就是以下能力：
- **对话与命令**：`send()`（发消息）、`stop()`（中断生成）、`onChunk()`（接收流式打字机片段）。
- **本地大模型**：`localChatLoad()`、`localChatUnload()`、`localChatProbe()`（探测显卡与模型状态）。
- **本地语音**：`voiceLoad()`、`voiceSynthesize()`（单句合成）、`voiceSynthesizeBatch()`（批量预合成）、`voiceCloneCreate()`（录音克隆声音）。
- **语音识别 (ASR)**：`asrStart()`、`asrAudio()`、`asrFinish()`。
- **本地翻译**：`translate()`、`translationInstall()`。
- **系统与资源**：`setupInstall()`（一键环境配置）、`wallpaperPick()`（选壁纸）、`sceneImport()`（导入 3D 场景）、`appUpdateCheck()`（检查软件更新）。

### 2.3 工程化细节模块
- `resource-download.cjs` & `resource-jobs.cjs`：大文件（几个 GB 的 AI 模型包）下载队列管理、进度回调、以及使用 `yauzl` 流式解压 `.zip`。
- `speech-cache.cjs` & `speech-cache-key.cjs`：把合成过的语音 WAV 缓存在本地，并用配置+文本生成唯一缓存 Key，下次说同一句话直接秒播。
- `app-update.cjs` & `update-blockmap.cjs`：软件自动更新，支持 Blockmap 差分更新（只下载修改过的数据块，省流量）。
- `atomic-json.cjs`：通过临时文件和重命名替换 JSON，避免直接覆盖目标文件时留下半份内容；持久化保证见第 5 节。

---

## 3. 从启动到首屏：先找进程的边界

1. `package.json` 的 `main` 指向 `electron/main.cjs`。主进程通过 `requestSingleInstanceLock()` 限制单实例，第二次启动会走 `openMain()` 唤回已有窗口（`electron/main.cjs:142-149`）。
2. `app.whenReady()` 后初始化账号存储、资源目录、权限处理与服务，再创建主窗口。`BrowserWindow` 的 `webPreferences` 显式设置 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，并指定 `preload.cjs`（`electron/main.cjs:149-189`）。
3. 主窗口拒绝新窗口打开和页面导航（`setWindowOpenHandler` / `will-navigate`）；权限处理也单独检查请求来源。例如麦克风只允许主窗口、主框架、授权时间内的音频请求。不要把这理解为所有窗口都共享同一份权限规则：桌宠和其他窗口各有各的 preload 与实现。
4. 界面初始化调用 `api.load()`；主进程读取 `state.json`，执行角色状态迁移并返回状态、密钥 **ID**、角色信息和当前档案 ID。React 使用返回值恢复界面（`electron/main.cjs:324-335`、`src/main.jsx:170`）。实际密钥不由 `load` 返回。

## 4. 跟一次聊天消息跨越 IPC

下面的行号用于定位，修改源码后应以函数名和通道名为准：

```text
src/main.jsx:483           api.send({id, mode, profileId, messages, ...})
       ↓
electron/preload.cjs:66    send → invoke('chat', request)
       ↓
electron/main.cjs:130      handle 检查 sender 和 senderFrame
electron/main.cjs:642      chat 参数校验、命令预检、选择本地或 API
       ↓                   本地 localChat.generate / API chat
electron/main.cjs:680      send('chunk', {id, text})
       ↓
electron/preload.cjs:72    onChunk → subscribe('chunk', fn)
src/main.jsx:267           按活动请求 id 匹配并追加消息
       ↓
electron/main.cjs:712      返回完整 bilingual 结果给 invoke 的调用方
```

- `invoke` 是一次请求与最终结果；`chunk` 是生成过程中主进程主动推送的事件。预加载的 `subscribe()` 返回取消订阅函数，组件卸载时应调用它，避免重复监听（`electron/preload.cjs:2-14`）。
- `handle()` 要求调用来自当前主窗口的 `webContents` 和主框架；这层来源检查之外，`chat` 本身还验证消息角色、数量和长度。因此暴露一个方法并不意味着可以信任它的参数（`electron/main.cjs:130-134, 642-646`）。
- 主进程使用共享 `controller` 控制正在进行的生成，并在异步命令预检之后再检查一次，避免两个请求在等待期间同时取得执行权。`stop` 会中止生成并取消相关本地对话和翻译；中止时返回 `{stopped:true}`（`electron/main.cjs:642-653, 713-717`）。
- API 路径的 `electron/chat.cjs` 校验地址：使用 HTTPS，或仅允许本机 HTTP；禁止 URL 凭据、查询和锚点。它处理 SSE 分块及非 SSE 的 JSON 响应，并使用传入的 `signal` 取消请求。主进程实际通过 `api-transport.cjs` 创建使用 Electron `net` 的传输，不要将测试注入的 `fetcher` 与生产网络路径混为一谈。
- `src/main.jsx` 接收 chunk 时核对活动请求 ID：旧请求迟到的片段不会追加到新请求。最终返回值还包含翻译状态，不能假设每次生成一定有完整日语结果。

## 5. 设置保存、档案切换与退出

1. 渲染进程调用 `save`；主进程先检查 `conversations`、`profiles`、序列化大小，并拒绝把常见凭据字段放进普通状态对象（`electron/main.cjs:392-397`）。凭据另经系统 `safeStorage`；密钥与 API origin 绑定，地址改变时需要重新验证和保存（`electron/main.cjs:106, 116-128`）。
2. `write()` 在入队时就计算目标路径并序列化数据，再通过 `saveQueue` 顺序写入；即使中途切换档案，先前排队的写入也不会改写到新档案。单次失败会传回调用方，但队列被恢复，后续写入仍能继续（`electron/main.cjs:91-104`）。
3. `writeAtomicJson()` 以随机名创建同目录临时文件，再重命名到目标；Windows 的 `EPERM`、`EACCES`、`EBUSY` 会按有限延迟重试。最终失败会抛错并保留临时文件供恢复（`electron/atomic-json.cjs:9-24`）。这能避免直接覆盖时留下半份 JSON，但源码没有执行 `fsync`，不应据此承诺突然断电时一定持久化。
4. `before-quit` 中先阻止默认退出、停止任务，再向渲染进程发 `flush-state`；界面保存当前状态后调用 `flushComplete(id, true/false)`。主进程最多等待 5 秒，然后等待清理和写入队列并退出（`electron/main.cjs:76-81, 880-886`、`src/main.jsx:170`）。超时或保存失败并不等于保存成功。

## 6. 自己动手验证

在项目根目录运行：

```powershell
node --test tests/atomic-json.test.cjs tests/main-pipeline.test.cjs
```

前者覆盖重命名短暂失败、持续失败及并发写入；后者使用测试替身验证主进程聊天、凭据约束、退出前 flush 等逻辑。它们不等同于真实窗口、实际网络和断电场景的端到端验证。阅读时可先找 `tests/main-pipeline.test.cjs` 中的 `flush-state`，再回到 `main.cjs` 追踪事件与 Promise 的先后顺序。

本次源码核对时（2026-11-27），上述命令运行 43 项，41 项通过；`explicit API mode overrides a saved local mode` 和 `API keys remain bound to their saved origin across chat and model discovery` 两项的请求次数断言均为期望 1、实际 2。应以当前测试输出为准，失败不意味着本节所有行为都已验证通过。

**练习**：若要新增一个只读取本地资源的能力，依次写出渲染层方法、preload 的固定通道映射、主进程 `handle` 和参数校验；说明渲染层收到的错误、窗口销毁时的行为，以及为什么不能直接把任意文件路径交给主进程读取。
