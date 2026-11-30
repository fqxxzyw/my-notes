# 10 · 前端聊天与流式语音源码走读

本文按当前工作区源码整理。先读 `01` 认识目录，再沿本文追踪一次聊天；桌面桥接和登录细节分别参见 `03`、`07`。源码经常调整，优先用函数名搜索，行号只是定位提示。

## 一、入口与边界

| 页面 | HTML 入口 | React 入口 | 作用 |
| --- | --- | --- | --- |
| 主界面 | `index.html` | `src/main.jsx` | 会话、设置、角色与语音协调 |
| 模型窗 | `model-window.html` | `src/model-window.jsx` | 模型展示、触摸与窗口状态 |
| 视觉窗 | `visual-window.html` | `src/visual-window.jsx` | 摄像头或屏幕相关交互 |

主界面在 `src/main.jsx` 的 `App()` 中通过 `const api=window.desktop` 使用预加载桥。桥在 `electron/preload.cjs` 把 `load/save/send` 等方法映射到 IPC；React 不直接承担网络请求或文件持久化。普通浏览器中没有该桥时，可展示预览，但 `send()` 会提示在桌面版使用，不能把预览当成完整桌面能力。

## 二、状态加载与保存：`App()`、`reloadAccountProfile()`

从 `src/main.jsx:73` 开始：

1. `s` 是经 `normalizeCharacters()` 整理的主状态，含角色、对话及配置；`draft`、`busy`、`error` 等是单独的界面状态。`sref.current=s` 让异步回调读取最新状态；`activeRequest` 和 `profileEpoch` 等 ref 保存不直接驱动渲染的过程信息。
2. 挂载 effect 调用 `api.load()`，合并默认值并恢复角色、密钥 ID 和档案 ID；同时单独获取账号、翻译和桌宠状态。事件监听的取消函数统一放在 `offs`，卸载时调用。没有 `api` 时只设置预览就绪。
3. `ready` 后 `s` 变化会设置 300 ms 定时保存；effect 清理会取消旧定时器，起到防抖作用。定时器捕获 `profileEpoch`，若期间切换档案，就跳过旧档案的待执行保存。
4. `reloadAccountProfile()` 使用 `profileReload.current` 合并重入，先递增 epoch，再加载新档案、重置相关 UI、停止语音并刷新账号状态。注意 epoch 检查针对**尚未开始执行的定时保存**，不要把它理解成取消已经发出的 IPC。
5. 主进程请求 flush 时，前端保存 `sref.current` 并调用 `flushComplete(id, true/false)`；这与平时的防抖保存是两条不同路径。加载失败会显示错误；不能假设失败也会进入 `ready`。

建议动手：搜索 `onAccountProfile`、`onFlushState`，对照 `electron/preload.cjs` 中的方法映射，画出事件方向；再搜索所有 `profileEpoch.current` 的读写，说明它覆盖的竞态范围。

## 三、一次消息：`send()` 与增量回调

从 `src/main.jsx:433` 开始阅读，注意它同时处理普通文字、视觉、桌宠、黑板和语音验证等分支：

1. 先检查空输入、忙碌状态和 `activeRequest`；无桥时提示预览限制。无图片时会先尝试 `api.conversationCommand()`：已识别的软件命令走本地动作并写入一组问答，不进入普通模型聊天。此分支用 reservation、状态快照和停止代数检查异步返回是否仍有效。
2. 普通请求校验视觉配置、API 配置或本地资源；桌宠请求还会做确认与时效检查。随后生成会话 ID `cid` 与回复 ID `id`，立即将用户消息和 `status: 'streaming'` 的空助手消息放入状态，设置 `busy`，用 `activeRequest.current={id,cid}` 标识当前请求。
3. `api.save(next)` 完成后构造最多最近 40 条可用历史，再调用 `api.send({id, mode, profileId, messages, ...})`。语音准备可以与回复并行；失败时文字流程仍有自己的状态处理。
4. `onChunk` 只接受 ID 与当前请求相同的增量，按 `cid` 和 `id` 找到消息追加正文。中文语音使用该文本流；日语语音另由 `onSpeechText` 接收翻译流，两条流都检查请求与语音代数，避免旧结果混入新朗读。
5. `api.send` 返回后再次核对 ID，更新 `done` / `stopped`、双语结果和关系进度；发生异常时将消息标为 `error`。`finally` 仅在 ID 仍属于当前请求时清除 busy，避免旧请求清理新请求。
6. `interruptConversation()` 停止语音、将当前消息标记为 `stopped`、清除活动请求并调用 `api.stop()`。停止并不等于删除已显示的消息；迟到的增量会被 ID 检查忽略。

语音开启时还有一个关键核对：最终 `speechText` 必须以前面已经收到的流式前缀开头，才补送余下部分并 `finish()`；否则抛错停止旧朗读，防止重复或把不一致的两份文本拼起来。具体处理中文隐藏标签的细节见 `send()` 内 `prefix` 的构造，不能将此校验泛化成所有输出文本完全一致。

## 四、增量文本如何变成有序声音

```text
onChunk / onSpeechText
    → StreamingSpeechSession.push()
    → spokenText() 清理不可朗读内容、保留稳定前缀
    → SmartSentenceStream 增量切句
    → OrderedSpeechScheduler 排队、合成、按序播放
    → finish() 排空；cancel() 停止并清理
```

### 1. 文本清洗与会话：`src/speech/streaming-session.mjs`

- `start(id)` 先取消旧会话，创建 `SmartSentenceStream` 与 `OrderedSpeechScheduler`，调用桥的 `begin`，可选 `prewarm`，准备完成后再喂数据。
- `push(text)` 将增量加入 `raw`，调用 `spokenText()` 得出可朗读的稳定前缀，再用 `spokenCursor` 只取新增部分。`src/speech/text.mjs` 暂缓未闭合的标记，并跳过代码块、部分标签和链接目标等。若已提交前缀发生变化，显式中止朗读，保留文字；此层 `raw` 上限为 16000 个 UTF-16 代码单元。
- `feed()` 按调度器容量逐步切句并提交，避免无限积累已接纳的 TTS 任务。日语模式会暂存不含假名的片段以等待合并；超长或结尾仍无法独立朗读时报错，不是简单地将所有中文直接读成日语。
- `finish()` 标记最终输入并冲刷剩余片段；`cancel()` 清空会话与队列。文字显示和语音队列是不同路径，语音出错并不代表聊天正文自动消失。

### 2. 切句：`src/speech/segmenter.mjs`

`SmartSentenceStream` 使用 `Intl.Segmenter` 识别字素簇，根据强弱标点、URL、括号、单词边界和预算决定切点。默认 `min / target / max` 为 `8 / 35 / 80` 加权单位，非字符数硬切线；普通单词尽量完整，病态超长输入还有应急路径。可配置 `splitOnComma`、`mergeShortSegments` 与 `preservePunctuation`。具体阈值见 `01`，需注意 `spokenText()` 的清洗和切句器自身的标点保留是两个不同步骤。

### 3. 顺序调度：`src/speech/scheduler.mjs`

`submit()` 给片段分配递增 `sequence`；`pump()` 按配置、引擎报告的能力和容量限制启动合成。默认配置最多 2 个并发任务，但引擎能力默认只有 1，实际取受限值；支持原生批处理时，后续合适片段可能合批，第一句不会为了凑批等待。`playNext()` 只播放 `nextPlay` 对应的已就绪任务，因此后面的片段即使先合成完成，也不会抢先播放。

队列数量、已准备片段和音频缓冲时长都有上限；合成失败策略可为 `abort`、`skip`、`retry`，默认 `abort`。`cancel()` 停止播放器并通知桥停止，`completion` 返回合成与播放是否发生及指标。指标和策略是观察性能及排错的入口，并非对所有引擎性能的保证。

## 五、断点、测试与练习

在项目根目录运行以下针对性测试，无需启动真实语音模型：

```powershell
node --test tests/speech-segmenter.test.cjs tests/speech-scheduler.test.cjs tests/streaming-speech-input.test.cjs
```

当前工作区另有 `tests/chat-voice-prewarm.test.cjs`；2026-11-27 运行时，其 5 个用例的 VM 测试环境缺少 `boardContext`，在进入预热断言前均报 `ReferenceError`。实际 `App` 中有该变量，不应将测试夹具缺失直接等同于产品运行时错误。

- 切句练习：将同一句按不同位置拆成增量，比较 URL、小数、成对引号和 emoji 的处理；检查最后一次 `push('', true)`。
- 并发练习：在 scheduler 测试中找“后提交先合成”的场景，解释 `nextPlay` 如何维护播放顺序，以及取消后为何不应继续播放。
- 请求练习：沿 `send()` 中的 `id`、`cid`、`previewSequence.current` 标注作用范围，分别说明为什么要检查它们；再追踪 `interruptConversation()` 与晚到的 `onChunk`。
- 排错顺序：先区分正文是否收到、翻译是否就绪、语音是否完成合成和是否实际播放；`send()` 的 `stages` 和调度器 `metrics` 可帮助定位，而单一的“有文字”不能证明语音已成功。
