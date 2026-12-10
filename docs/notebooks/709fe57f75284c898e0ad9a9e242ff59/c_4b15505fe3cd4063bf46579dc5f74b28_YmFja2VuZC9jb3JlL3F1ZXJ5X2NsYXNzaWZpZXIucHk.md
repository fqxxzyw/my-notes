# backend/core/query_classifier.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/backend/core/query_classifier.py`，共 455 行。它把 QA 的用户 Query 二分类为 `general`（公开 IT 概念，LLM 可直接答）或 `specialized`（课程/项目专属，必须检索知识库），同时包含 MiniLM 微调训练代码。

## 阈值与单例（L15–83）

```python
GENERAL_CONFIDENCE_THRESHOLD = 0.85

class QueryClassifier:
    _instance: Optional["QueryClassifier"] = None

    def __init__(self, train_model: bool = False):
        if train_model:
            self.model_path = get_abs_path(
                get_settings().classifier_model_path)
            self.output_dir = get_abs_path(
                get_settings().classifier_finetuned_model_path)
        else:
            self.model_path = get_abs_path(
                get_settings().classifier_finetuned_model_path)

        device = 0 if torch.cuda.is_available() else -1
        from transformers import pipeline as hf_pipeline
        self._pipeline = hf_pipeline(
            task="text-classification",
            model=self.model_path,
            device=device,
            top_k=None,
            truncation=True,
            max_length=128,
            model_kwargs={"attn_implementation": "eager"},
        )

    @classmethod
    def get_instance(cls):
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance
```

**训练/推理路径。** `train_model=True` 加载基座 MiniLM（`classifier_model_path`），用于微调；默认 False 加载微调后的模型（`classifier_finetuned_model_path`），用于推理。

**设备。** 有 CUDA 用 GPU（device=0），否则 CPU（-1）。`top_k=None` 返回所有标签分数，`max_length=128` 截断 Query。`attn_implementation="eager"` 绕开 CPU 上 SDPA 的 meta tensor bug。

## 推理 classify（L297–335）

```python
def classify(self, text: str) -> tuple[str, float]:
    raw_outputs = self._pipeline(text)[0]

    general_score = None
    for item in raw_outputs:
        if item["label"] == "general":
            general_score = item["score"]
            break

    if general_score >= GENERAL_CONFIDENCE_THRESHOLD:
        label, confidence = "general", general_score
    else:
        label, confidence = "specialized", 1.0 - general_score

    logger.info("query_classifier.result", ...)
    return label, confidence
```

**决策。** 只认 `P(general)`：≥0.85 → general，confidence = P(general)；否则 specialized，confidence = 1 - P(general)。阈值偏高是业务取舍：专业问题误判成 general 会被 LLM 用自身知识回答，可能与课程内容矛盾；宁可多走一次 RAG。

**隐含假设。** pipeline 输出里必须有 `general` 标签；如果只有 `specialized`，`general_score=None`，`None >= 0.85` 会抛 `TypeError`。当前模型是二分类，正常输出两个标签，所以没暴露。

## 微调训练（L87–294）

```python
def train(self, data_path, output_dir=None, epochs=8,
          batch_size=64, lr=2e-5, max_length=128,
          val_ratio=0.1, test_ratio=0.1, seed=42):
    ...
```

**数据。** JSONL，每行 `{"text": ..., "label": "general/specialized"}`；`_load_jsonl` 校验空 text/非法 label。**切分。** `_stratified_split` 按标签分层，保证训练/验证/测试集类别比例一致；每类至少 1 条验证/测试。**训练。** `Trainer` + `EarlyStoppingCallback(patience=2)`，按 `f1_macro` 选最优 checkpoint；`fp16` 仅在 CUDA。**保存。** `trainer.save_model` + `tokenizer.save_pretrained` 到 `classifier_finetuned_model_path`。

## 面试题

### 题 1 · `P(general)=0.84` 和 `0.86` 分别返回什么？

**面试官问法。** `classify` 里阈值为 0.85。模型输出 `P(general)=0.84` 时 label/confidence 是什么？`0.86` 呢？为什么 specialized 的 confidence 用 `1 - P(general)`？如果 pipeline 输出里没有 `general` 标签，会怎样？

**口述答案。** 0.84 → `("specialized", 0.16)`；0.86 → `("general", 0.86)`。二分类下两个概率互补，specialized 的置信度就是 `1 - P(general)`。没有 `general` 标签时 `general_score=None`，`None >= 0.85` 抛 `TypeError`；这是代码的隐含假设，正常二分类模型不会出现。

**展开推导。**

1. `raw_outputs` 是 `[{"label": "general", "score": ...}, {"label": "specialized", "score": ...}]`。
2. 遍历找 `general` 的分数；找到就停。
3. `>= 0.85` → general；否则 specialized，confidence 取补数。
4. 阈值是业务线，不是模型准确率；调阈值会改变漏判/误判的代价。

| P(general) | label | confidence |
|---|---|---|
| 0.86 | general | 0.86 |
| 0.84 | specialized | 0.16 |
| 0.50 | specialized | 0.50 |
| 缺失 | `TypeError` | — |

**递进追问。**

**追问 1 · 为什么阈值不设 0.5？** 0.5 会让很多边界 Query 被判 general，直接跳过 RAG；课程专属问题一旦跳过知识库，答案可能和教材矛盾。0.85 偏保守，宁可多检索。

**追问 2 · 置信度高就一定准吗？** 不一定；模型可能过自信。要看验证集/混淆矩阵，必要时做温度校准或人工抽检。

**常见误答。** “confidence 永远是 P(general)。” 不是，specialized 时是补数。

### 题 2 · 训练模式和推理模式加载的模型有什么不同？

**面试官问法。** `QueryClassifier(train_model=True)` 和 `QueryClassifier()` 分别加载哪个路径？如果微调模型目录不存在，什么时候报错？训练时为什么要 `ignore_mismatched_sizes=True`？`attn_implementation="eager"` 解决什么问题？

**口述答案。** 训练模式加载基座 `classifier_model_path`（all-MiniLM-L6-v2），推理模式加载微调后的 `classifier_finetuned_model_path`。微调目录不存在时，推理模式在 `__init__` 的 `pipeline(...)` 加载阶段报错；如果是在 lifespan 预热，会被捕获成 warning，首次请求再失败。`ignore_mismatched_sizes=True` 让分类头从 2 类随机初始化，允许基座没有 2 类头。`eager` 绕开 CPU 上 SDPA 的 meta tensor bug。

**展开推导。**

1. `train_model=True` 走训练分支，`output_dir` 指向微调保存目录；`train()` 结束后保存。
2. 默认推理分支只读微调目录；目录缺失/权重不完整 → `pipeline` 加载失败。
3. `AutoModelForSequenceClassification.from_pretrained(..., num_labels=2, ignore_mismatched_sizes=True)` 允许分类头尺寸不匹配。
4. `model_kwargs={"attn_implementation": "eager"}` 避免 transformers 新版 SDPA 在 CPU 上把 mask 放到 meta device。

| 模式 | 模型路径 | 用途 |
|---|---|---|
| `train_model=True` | 基座 MiniLM | 微调 |
| 默认 | 微调模型 | 推理 |
| 微调目录缺失 | 默认模式加载失败 | 预热 warning/首请求失败 |

**递进追问。**

**追问 1 · 为什么训练/推理要分开两个路径？** 训练要改分类头、保存新权重；推理只读最终权重，不能覆盖基座。分开避免误把训练中的 checkpoint 当推理模型。

**追问 2 · 训练数据很少时怎么办？** 分层切分每类至少 1 条验证/测试，数据太少时指标不稳定；可以增大验证比例、交叉验证，或先用规则/LLM 兜底，不要硬训。

**常见误答。** “推理也会加载基座再微调。” 不会，推理直接加载微调后的权重；基座只在训练模式用。
