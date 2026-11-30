# 05 · 本地语音推理原理 (`inference/`)

`inference/` 目录负责**把文字变成雪乃的声音（TTS）**，支持"零样本声音克隆"——只需要提供一段 3~10 秒的雪乃原声参考音频，用于条件化生成语音；实际语言支持、音质和效果取决于模型、配置与参考音频。

---

## 1. GPT-SoVITS 是怎么工作的？

传统的机械语音合成听起来像导航播报，没有感情。**GPT-SoVITS** 把人类说话拆解成了 **"怎么断句和表达情绪（GPT）"** 和 **"这是谁的音色（SoVITS）"** 两个神经网络阶段：

```mermaid
flowchart LR
    Ref["3-10秒参考音频"] --> HuBERT["HuBERT 提取语义特征"]
    Ref --> Timbre["提取说话人音色特征"]
    Text["目标台词文本"] --> BERT["BERT 提取语言学/韵律特征"]
    
    HuBERT --> GPT["阶段1: GPT 模型 (.ckpt)<br/>预测语音语义 Token 序列"]
    BERT --> GPT
    
    GPT --> SoVITS["阶段2: SoVITS 模型 (.pth)<br/>结合音色重构出最终 WAV 波形"]
    Timbre --> SoVITS
```

1. **特征提取（准备原料）**：
   - **HuBERT**：听懂参考音频里的发音习惯、语速和停顿节奏。
   - **BERT**：读懂目标文本的语义，知道哪里该重读、多音字该怎么念。
2. **阶段一：GPT（`.ckpt` 权重）**：
   - 就像大语言模型接龙一样，GPT 根据参考音频的风格和目标文本，一个接一个地预测出声音的"语义 Token"（决定**语气、停顿、情绪**）。
3. **阶段二：SoVITS（`.pth` 权重）**：
   - 拿到 GPT 预测的语义 Token，再叠加上参考音频提取出来的**音色指纹**，通过变分自编码器和声码器还原成最终的 `.wav` 音频文件。

---

## 2. 本项目的工程化封装 (`inference/worker.py`)

原版 GPT-SoVITS 是一个带网页界面的大项目，直接塞进桌面软件会非常笨重。本项目做了精简封装：
1. **无界面纯推理子进程**：不启动 WebUI，不占端口，只通过 `stdin/stdout` 的 JSONL 接收 Electron 发来的台词并返回 Base64 编码的 WAV 数据。
2. **推理时的离线保护**：
   - 启动时强制设置 `HF_HUB_OFFLINE=1`和 `TRANSFORMERS_OFFLINE=1`。
   - 原版依赖的 `fast_langdetect` 语种检测库默认会偷偷联网下载模型，代码里用 `configure_offline_language_detection()` 拦截了下载函数，强制它使用本地打包好的轻量模型 `lid.176.ftz`。
3. **真假显卡探测与显存爆炸（OOM）自动救场**：
   - 很多用户电脑有 N 卡驱动但 PyTorch 算子跑不起来。`device_info()` 会真的在 `cuda:0` 上建一个张量算一遍 `1 + 1` 来验明正身。
   - 推理过程中如果显卡显存不够（OOM）或报 `cublas_status` 错误，`worker.py` 仅在启用 `cpuFallback` 且错误被识别为 GPU 故障时清理显存、重新加载 CPU 并重试；其他错误仍会返回给调用方。

## 3. 函数级请求走读

- `main()` 每行读取一个 JSON 请求，用 `id` 对应结果；`probe`、`load`、`synthesize`、`synthesize_batch` 分别检测、加载、单段合成与批量合成。标准输出保留给协议，诊断输出转到标准错误。
- `Engine.load()` 校验路径、设备与参考音频时长（3–10 秒），准备上游 TTS 配置；缺资源不会在这里隐式下载。`device_info()` 真正执行 CUDA 张量运算，实际加载设备仍以返回的 metadata 为准。
- `Engine.synthesize()` 校验文本长度（1–500 字符）与语速（0.5–2.0），按配置选择中文或日语；日语路径要求文本含假名。`synthesize_batch()` 接受 1–3 句并沿用 500 字符上限。
- 推理后检查音频非空、采样率一致、数值有限和大小上限，再编码为 PCM 16 位 WAV 的 Base64；调用方需要解码，不能把结果当作磁盘路径。

**练习**：从 `electron/speech.cjs` 找到 worker 调用，再对照 `main()` 的 method 和响应；分别检查缺模型、参考音频超时长和禁用 CPU 回退时的错误处理。完整试听需要实际准备运行时、权重与音频，静态阅读不能证明硬件或音质通过。
