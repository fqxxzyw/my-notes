# scripts/seed_interview_questions.py 源码精讲

## 文件定位与前置知识

对应原文件 `D:/soft/python/EduAgentCode/scripts/seed_interview_questions.py`，共 102 行。它向 `interview_questions` 表插入 10 道“AI大模型开发工程师”岗位的面试题，供 `load_context_node` 的 DB 题库分支读取。

前置知识：

- `interview_questions` 表结构见 `scripts/init_db.sql` L167–179：`content`、`difficulty`（CHECK easy/medium/hard）、`tags`（JSONB）、`target_position`、`tenant_id`、`is_active`；
- 脚本复用 `backend.dependencies.AsyncSessionLocal`，和业务节点同一种 SQLAlchemy 异步写法；
- `backend.config.Settings` 的 `env_file` 是绝对路径 `.env.local`，所以导入 `backend.*` 后配置能读到，不依赖脚本自己 `load_dotenv`。

## 导入期副作用（L5–12）

```python
import sys, asyncio, json
sys.path.insert(0, ".")

from dotenv import load_dotenv
load_dotenv(".env.local")

from sqlalchemy import text
from backend.dependencies import AsyncSessionLocal
```

`sys.path.insert(0, ".")` 和 `load_dotenv(".env.local")` 都依赖**当前工作目录**。只有从项目根目录执行 `python scripts/seed_interview_questions.py` 才成立；从别的目录执行会 `ModuleNotFoundError: backend` 或读不到环境变量（按代码推导）。

`load_dotenv(".env.local")` 在这里其实是冗余的：`backend.config` 自己用绝对路径加载。但保留它能让脚本在导入 backend 之前就拿到环境变量版本。

## 题目数据（L14–67）

`TARGET_POSITION = "AI大模型开发工程师"`，10 道题覆盖 Transformer、微调、RAG、向量库、KV Cache、LangChain、RAG 评测、Prompt、量化、LangGraph。难度分布：

| 难度 | 数量 | 题号 |
|---|---|---|
| easy | 2 | 第 3、8 题 |
| medium | 5 | 第 1、2、4、6、10 题 |
| hard | 3 | 第 5、7、9 题 |

每题结构：

```python
{
    "content": "请解释 Transformer 的自注意力机制...",
    "difficulty": "medium",
    "tags": ["Transformer", "Self-Attention", "深度学习基础"],
}
```

`tags` 在 Python 里是 `list`，入库前必须 `json.dumps(..., ensure_ascii=False)` 转成 JSON 字符串；`ensure_ascii=False` 保证中文标签不被转成 `\uXXXX`。

## 插入与事务（L70–87）

```python
async def main():
    async with AsyncSessionLocal() as session:
        async with session.begin():
            for q in QUESTIONS:
                await session.execute(
                    text("""
                        INSERT INTO interview_questions
                            (content, difficulty, tags, target_position, tenant_id, is_active)
                        VALUES
                            (:content, :difficulty, :tags, :target_position,
                             'tenant_default', TRUE)
                    """),
                    {
                        "content": q["content"],
                        "difficulty": q["difficulty"],
                        "tags": json.dumps(q["tags"], ensure_ascii=False),
                        "target_position": TARGET_POSITION,
                    },
                )
```

`async with session.begin()` 开启事务，正常退出提交，异常回滚；所以 10 条要么全进、要么全不进。`tenant_id` 和 `is_active` 是 SQL 字面量，不从参数传。

`id`、`created_at`、`updated_at` 都用表默认值（UUID / NOW()），脚本不传。

**幂等性：没有。** 表上只有主键唯一，没有 `(content, target_position)` 唯一约束，重复运行会插入第二份 10 条。`load_context_node` 的查询有 `LIMIT 20`，重复数据会挤占名额并造成重复出题。

## 验证查询（L89–99）

```python
async with AsyncSessionLocal() as session:
    result = await session.execute(
        text("SELECT id, difficulty, LEFT(content, 30) AS preview "
             "FROM interview_questions WHERE target_position = :pos "
             "ORDER BY created_at"),
        {"pos": TARGET_POSITION})
    rows = result.mappings().all()

print(f"\n插入成功，共 {len(rows)} 条题目：")
for i, r in enumerate(rows, 1):
    print(f"  {i:2d}. [{r['difficulty']:6s}] {r['preview']}...")
```

验证用**新的 session**，确保读到已提交数据。`ORDER BY created_at` 只到秒，同批插入的顺序可能不稳定；`LEFT(content,30)` 只取前 30 字做预览。`{r['difficulty']:6s}` 左对齐补空格，`easy`/`medium`/`hard` 都能对齐。

## 执行前 → 条件 → 执行后

| 阶段 | 条件 | 结果 |
|---|---|---|
| 导入 | cwd = 项目根 | `backend` 可导入、env 可读 |
| 建会话 | PostgreSQL 可达 | `AsyncSessionLocal` 连接 |
| 循环插入 | 无冲突约束 | 每次运行追加 10 行 |
| 事务退出 | 无异常 | 提交 |
| 验证 | 按 `target_position` 查 | 打印总数与预览 |
| 异常 | 任一 SQL 失败 | 事务回滚，异常上抛 |

脚本末尾 `asyncio.run(main())`（L102）**没有**放在 `if __name__ == "__main__"` 里。这意味着 `import seed_interview_questions` 也会执行插入；作为被导入模块是不安全的。

## 面试题

### 题 1 · 这个 seed 脚本重复运行会怎样？如何改成幂等？

**面试官问法。** `seed_interview_questions.py` 里只有普通 `INSERT`，没有 `ON CONFLICT`。重复跑会插重复吗？`load_context_node` 会受什么影响？如果让你改成幂等，有哪几种做法？

**口述答案。** 会重复。表上只有主键唯一，题目内容没有唯一约束，每跑一次就多 10 条。`load_context` 按岗位查题并 `LIMIT 20`，重复题会占名额、导致同一道题被反复问，还浪费 LLM 出题的补充空间。改法有三种：给 `(tenant_id, target_position, content)` 加唯一索引并 `ON CONFLICT DO NOTHING`；插入前按 `target_position` 删除旧数据再插；用固定 ID + `ON CONFLICT (id) DO UPDATE`。

**展开推导。**

1. `interview_questions` 的 DDL 只有 `id UUID PRIMARY KEY`，没有业务唯一键。
2. `_fetch_questions` 的 SQL 是 `WHERE target_position = :target OR 'general' ... LIMIT 20`，重复行会一起被选中。
3. `question_bank` 里每项 `asked=False`，重复题会被当成不同题依次问。
4. 唯一索引方案要注意 `content` 是 TEXT，长文本建唯一索引有长度/性能成本，可用内容哈希列。
5. 固定 ID 方案和 `seed_standard_exam.py` 的思路一致，便于反复重置。

| 方案 | 幂等 | 保留人工修改 | 复杂度 |
|---|---|---|---|
| 唯一索引 + DO NOTHING | 是 | 是 | 中 |
| 先删后插 | 是 | 否 | 低 |
| 固定 ID + UPSERT | 是 | 覆盖 | 低 |

**递进追问。**

**追问 1 · 为什么 `tags` 要 `json.dumps`，直接传 list 不行吗？** SQLAlchemy `text()` 的参数会按 DBAPI 规则绑定，asyncpg 不知道该把 list 编码成 JSONB；传字符串后由 PostgreSQL 按目标列类型解析。直接传 list 会报类型错误（按代码推导）。

**追问 2 · `session.begin()` 和 `session.commit()` 有什么区别？** `begin()` 是上下文管理器，退出时自动 commit、异常自动 rollback；手写 `commit()` 要自己保证异常路径回滚。

**常见误答。** “重复运行只会覆盖。” 没有唯一约束，`INSERT` 不会覆盖，只会追加。

### 题 2 · 这 10 道题在面试流程里怎么被使用？LLM 动态出题和 DB 题库是什么关系？

**面试官问法。** `load_context_node` 首轮会同时查 DB 题库和调 LLM 出题，这个脚本灌的 10 道题在最终 `question_bank` 里处于什么位置？如果 LLM 出题失败会怎样？`target_position` 为什么写成精确的“AI大模型开发工程师”？

**口述答案。** 最终题库是 `llm_questions + db_questions`，LLM 生成的岗位题在前，DB 题在后兜底/补充。LLM 失败返回 `[]`，题库就只剩 DB 题，面试仍能进行。`target_position` 必须和创建会话时传的岗位完全一致（或题库里放 `general` 通用题），否则 `WHERE target_position = :target` 查不到。

**展开推导。**

1. `_fetch_questions` 的过滤条件是 `target_position = :target OR target_position = 'general' AND is_active = TRUE`，按难度排序后 `LIMIT 20`。
2. `_generate_questions_by_llm` 产出 `id=llm_0...`，DB 题 `id` 是 UUID 字符串，合并后靠 `id` 区分。
3. `_respond_tech_base` 取 `unasked[0]`，所以 LLM 题会先被问。
4. LLM 出题异常被 `except` 吞掉并 `logger.warning`，返回 `[]`，不会阻断首轮。
5. 岗位字符串是精确匹配，前端传“AI大模型开发工程师”才能命中这 10 条。

| 来源 | id 形态 | 顺序 | 失败影响 |
|---|---|---|---|
| LLM | `llm_0`… | 前 | 返回空，降级 DB |
| DB | UUID | 后 | 查询失败返回空 |

**递进追问。**

**追问 1 · 为什么 DB 题要 `ORDER BY CASE difficulty ... RANDOM()`？** 先按难度（medium 优先）分层，再同层随机，既有难度梯度又避免每次同一顺序。`LIMIT 20` 控制题库规模。

**追问 2 · `is_active` 有什么用？** 软删除开关；下架题目不用删行，设为 FALSE 即可，历史会话/统计仍可追溯。

**常见误答。** “LLM 出题失败会导致首轮报错。” 不会，`_generate_questions_by_llm` 内部捕获异常并返回空列表。
