## MySQL 异步模块

在 Python 中操作 MySQL，同步模块会阻塞（等数据库返回才能继续），异步模块可以在等待数据库响应时去做别的事，**并发性能大幅提升**。

---

### 一、常见 MySQL 异步模块对比

| 模块                                 | 安装                                       | 特点                            | 适用框架          |
| ------------------------------------ | ------------------------------------------ | ------------------------------- | ----------------- |
| **aiomysql**                         | `pip install aiomysql`                     | 最经典，基于 PyMySQL 的异步封装 | asyncio 原生      |
| **asyncmy**                          | `pip install asyncmy`                      | 性能更高，C 扩展实现            | FastAPI / aiohttp |
| **databases**（databases[aiomysql]） | `pip install databases[aiomysql]`          | SQLAlchemy 风格，ORM 体验       | FastAPI           |
| **Tortoise ORM**                     | `pip install tortoise-orm[asyncmy]`        | 类似 Django ORM 的异步 ORM      | FastAPI / asyncio |
| **SQLAlchemy 2.0 async**             | `pip install sqlalchemy[asyncio] aiomysql` | 官方异步支持，生态最全          | FastAPI / 通用    |

---

### 二、aiomysql 基础用法（最经典）

### 安装

```bash
pip install aiomysql
```

### 基本查询

```python
import asyncio
import aiomysql

async def main():
    # 1. 创建连接池
    pool = await aiomysql.create_pool(
        host="127.0.0.1",
        port=3306,
        user="root",
        password="123456",
        db="edu_rag",
        charset="utf8mb4",
        autocommit=True,
    )

    # 2. 从池中取连接，执行查询
    async with pool.acquire() as conn:
        async with conn.cursor() as cur:
            # 查询
            await cur.execute("SELECT id, question, answer FROM faq LIMIT 5")
            rows = await cur.fetchall()
            for row in rows:
                print(row)

    # 3. 关闭连接池
    pool.close()
    await pool.wait_closed()

asyncio.run(main())
```

### 插入数据

```python
async with pool.acquire() as conn:
    async with conn.cursor() as cur:
        sql = "INSERT INTO faq (question, answer) VALUES (%s, %s)"
        await cur.execute(sql, ("什么是RAG？", "RAG是检索增强生成..."))
        # autocommit=True 时自动提交，否则需要：
        # await conn.commit()
```

---

### 三、在 FastAPI 中用（实战场景）

```python
from fastapi import FastAPI
import aiomysql

app = FastAPI()
pool = None

@app.on_event("startup")
async def startup():
    global pool
    pool = await aiomysql.create_pool(
        host="127.0.0.1", port=3306,
        user="root", password="123456",
        db="edu_rag", charset="utf8mb4",
        autocommit=True,
    )

@app.on_event("shutdown")
async def shutdown():
    pool.close()
    await pool.wait_closed()

@app.get("/faq/{faq_id}")
async def get_faq(faq_id: int):
    async with pool.acquire() as conn:
        async with conn.cursor(aiomysql.DictCursor) as cur:
            await cur.execute("SELECT * FROM faq WHERE id = %s", (faq_id,))
            result = await cur.fetchone()
            return result or {"error": "未找到"}
```

> FastAPI 天然异步，搭配 aiomysql 是最常见的组合。

---

### 四、SQLAlchemy 2.0 异步（ORM 方式）

```bash
pip install sqlalchemy[asyncio] aiomysql
```

```python
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from sqlalchemy.orm import sessionmaker, declarative_base
from sqlalchemy import Column, Integer, String, Text

# 1. 创建异步引擎
engine = create_async_engine(
    "mysql+aiomysql://root:123456@127.0.0.1:3306/edu_rag",
    echo=True,
)

# 2. 定义模型
Base = declarative_base()

class FAQ(Base):
    __tablename__ = "faq"
    id = Column(Integer, primary_key=True)
    question = Column(String(500))
    answer = Column(Text)

# 3. 异步查询
async_session = sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

async def get_faq(faq_id: int):
    async with async_session() as session:
        result = await session.get(FAQ, faq_id)
        return result

# 4. 建表
async def init_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
```

---

### 五、同步 vs 异步对比

|                 | 同步（PyMySQL） | 异步（aiomysql）   |
| --------------- | --------------- | ------------------ |
| 执行方式        | 阻塞等待        | 非阻塞             |
| 并发查询 100 次 | 串行，约 10 秒  | 并发，约 0.5 秒    |
| FastAPI 兼容    | 需要放线程池    | 原生支持           |
| 代码复杂度      | 简单            | 需要理解 asyncio   |
| 调试难度        | 低              | 高（异步栈难调试） |

---

### 六、你们项目里可能用到异步的场景

```python
# 场景：用户提问后，同时做两件事
async def handle_question(question: str):
    # 并发执行，不互相等待
    faq_result, vector_result = await asyncio.gather(
        search_faq_from_mysql(question),     # MySQL 查 FAQ
        search_docs_from_milvus(question),   # Milvus 向量检索
    )
    
    if faq_result:
        return faq_result  # FAQ 命中，直接返回
    return await llm_generate(vector_result)  # 没命中，走 LLM 生成
```

> 同步写法的话，MySQL 查完才能查 Milvus，总时间 = MySQL + Milvus。异步并发的话，总时间 ≈ max(MySQL, Milvus)，**快了一倍**。

---

### 七、选型建议

| 场景                   | 推荐                                         |
| ---------------------- | -------------------------------------------- |
| FastAPI 项目，需要 ORM | **SQLAlchemy 2.0 async + aiomysql**          |
| FastAPI 项目，纯 SQL   | **aiomysql**                                 |
| 追求极致性能           | **asyncmy**（C 扩展，比 aiomysql 快 2-3 倍） |
| 不想学异步，同步够用   | PyMySQL（同步，简单稳定）                    |

> 经验：如果 QPS 不高（<100），同步 PyMySQL 完全够用，没必要上异步。异步的价值在高并发场景才体现。

## FAQ 高频问答对的更新策略

---

### 一、增量 vs 全量

| 策略         | 说明                                   | 适用场景                        |
| ------------ | -------------------------------------- | ------------------------------- |
| **增量更新** | 只更新有变化的 FAQ（新增、修改、删除） | ✅ **生产环境首选**，效率高      |
| **全量更新** | 每次把所有 FAQ 重新覆盖一遍            | 数据量小（<1000条）或首次初始化 |

**实际项目里几乎都是增量更新**，全量只在首次建库或数据修复时用。

---

### 二、增量更新的 3 种触发方式

#### 方式 1：手动触发（运营后台）

```python
# 运营人员在后台修改了 FAQ，点击"保存"时触发
async def update_faq(faq_id: int, new_question: str, new_answer: str):
    # 1. 更新 MySQL
    await mysql_execute(
        "UPDATE faq SET question=%s, answer=%s WHERE id=%s",
        (new_question, new_answer, faq_id)
    )
    
    # 2. 重新生成向量，更新 Milvus
    new_vector = await embedding_model.aembed_query(new_question)
    await milvus.upsert(
        collection_name="faq_vectors",
        data=[new_vector],
        ids=[faq_id]  # 用 faq_id 作为 Milvus 的主键
    )
    
    # 3. 清除 Redis 缓存（如果有）
    await redis.delete(f"faq:{faq_id}")
```

> 触发时机：运营人员手动修改 → 即时生效

---

#### 方式 2：定时任务（定期同步）

> 也可以借助linux的crontab模块
>
> **Linux 定时调度 Python 脚本：**
>
> 主要有两种方式：**crontab**（最经典）和 **systemd timer**（更现代）。
>
> ---
>
> **一、crontab（最常用）**
>
> 1. 基本用法
>
> ```bash
> # 编辑当前用户的定时任务
> crontab -e
> ```
>
> 在打开的编辑器里添加一行：
>
> ```bash
> # 每天凌晨2点执行脚本
> 0 2 * * * /usr/bin/python3 /home/user/faq_sync.py >> /home/user/faq_sync.log 2>&1
> ```
>
> 2. cron 表达式格式
>
> ```
> ┌───── 分钟 (0-59)
> │ ┌───── 小时 (0-23)
> │ │ ┌───── 日期 (1-31)
> │ │ │ ┌───── 月份 (1-12)
> │ │ │ │ ┌───── 星期 (0-7, 0和7都是周日)
> │ │ │ │ │
> * * * * * 命令
> ```
>
> 3. 常用示例
>
> ```bash
> # 每天凌晨2点
> 0 2 * * * /usr/bin/python3 /home/user/script.py
> 
> # 每小时执行
> 0 * * * * /usr/bin/python3 /home/user/script.py
> 
> # 每30分钟
> */30 * * * * /usr/bin/python3 /home/user/script.py
> 
> # 每周一早上8点
> 0 8 * * 1 /usr/bin/python3 /home/user/script.py
> 
> # 每月1号凌晨3点
> 0 3 1 * * /usr/bin/python3 /home/user/script.py
> 
> # 每5分钟
> */5 * * * * /usr/bin/python3 /home/user/script.py
> ```
>
> 4. 日志重定向
>
> ```bash
> # 输出到日志文件（追加模式）
> 0 2 * * * /usr/bin/python3 /home/user/script.py >> /home/user/script.log 2>&1
> 
> # 丢弃输出（不记录日志）
> 0 2 * * * /usr/bin/python3 /home/user/script.py > /dev/null 2>&1
> ```
>
> 5. 激活虚拟环境后执行
>
> ```bash
> # 用虚拟环境的 Python
> 0 2 * * * /home/user/venv/bin/python /home/user/script.py >> /home/user/script.log 2>&1
> ```
>
> 6. 管理命令
>
> ```bash
> crontab -l    # 查看当前所有定时任务
> crontab -e    # 编辑定时任务
> crontab -r    # 删除所有定时任务
> ```
>
> ---
>
> **二、用 shell 脚本包装（推荐）**
>
> 直接在 crontab 里写长命令容易出错，推荐先写一个 shell 脚本：
>
> 编写脚本
>
> ```bash
> vim /home/user/run_faq_sync.sh
> ```
>
> ```bash
> #!/bin/bash
> 
> # 激活虚拟环境
> source /home/user/venv/bin/activate
> 
> # 切换到项目目录
> cd /home/user/edu_rag
> 
> # 执行 Python 脚本
> python faq_sync.py >> /home/user/logs/faq_sync.log 2>&1
> 
> # 记录执行时间
> echo "=== $(date '+%Y-%m-%d %H:%M:%S') 执行完成 ===" >> /home/user/logs/faq_sync.log
> ```
>
> 赋予执行权限
>
> ```bash
> chmod +x /home/user/run_faq_sync.sh
> ```
>
> 在 crontab 中调用
>
> ```bash
> crontab -e
> ```
>
> ```bash
> # 每天凌晨2点执行
> 0 2 * * * /home/user/run_faq_sync.sh
> ```
>
> ---
>
> **三、systemd timer（更现代）**
>
> 1. 创建 service 文件
>
> ```bash
> sudo vim /etc/systemd/system/faq-sync.service
> ```
>
> ```ini
> [Unit]
> Description=FAQ Sync Task
> 
> [Service]
> Type=oneshot
> User=user
> WorkingDirectory=/home/user/edu_rag
> ExecStart=/home/user/venv/bin/python faq_sync.py
> StandardOutput=append:/home/user/logs/faq_sync.log
> StandardError=append:/home/user/logs/faq_sync.log
> ```
>
> 2. 创建 timer 文件
>
> ```bash
> sudo vim /etc/systemd/system/faq-sync.timer
> ```
>
> ```ini
> [Unit]
> Description=FAQ Sync Timer
> 
> [Timer]
> # 每天凌晨2点
> OnCalendar=*-*-* 02:00:00
> # 如果错过了（机器关机），开机后补执行
> Persistent=true
> 
> [Install]
> WantedBy=timers.target
> ```
>
> 3. 启用
>
> ```bash
> sudo systemctl daemon-reload
> sudo systemctl enable faq-sync.timer
> sudo systemctl start faq-sync.timer
> ```
>
> 4. 管理命令
>
> ```bash
> # 查看所有定时器
> systemctl list-timers
> 
> # 查看下次执行时间
> systemctl list-timers faq-sync.timer
> 
> # 手动触发一次
> sudo systemctl start faq-sync.service
> 
> # 查看执行日志
> journalctl -u faq-sync.service
> ```
>
> ---
>
> **四、crontab vs systemd timer 对比**
>
> |            | crontab    | systemd timer       |
> | ---------- | ---------- | ------------------- |
> | 配置难度   | 简单       | 稍复杂              |
> | 日志管理   | 自己重定向 | journalctl 统一管理 |
> | 错过补执行 | ❌ 不支持   | ✅ `Persistent=true` |
> | 依赖管理   | 无         | 可配置依赖关系      |
> | 环境变量   | 需手动设置 | service 文件里设    |
> | 适用场景   | 简单脚本   | 生产环境正式服务    |
>
> ---
>
> **五、你们项目里的场景**
>
> FAQ 每天凌晨同步高频问答：
>
> ```bash
> crontab -e
> ```
>
> ```bash
> # 每天凌晨2点同步 FAQ 统计数据
> 0 2 * * * /home/user/run_faq_sync.sh
> 
> # 每小时更新 hit_count 到 MySQL
> 0 * * * * /home/user/run_hit_count_sync.sh
> 
> # 每周一凌晨3点清理过期日志
> 0 3 * * 1 /home/user/run_log_cleanup.sh
> ```
>
> ---
>
> **六、常见坑**
>
> | 问题                           | 原因                   | 解决                                             |
> | ------------------------------ | ---------------------- | ------------------------------------------------ |
> | 脚本手动跑正常，crontab 跑报错 | 环境变量缺失           | 用绝对路径，或在 shell 脚本里 `source ~/.bashrc` |
> | Python 找不到模块              | 没用虚拟环境的 Python  | 用 `/home/user/venv/bin/python` 全路径           |
> | 中文乱码                       | 编码问题               | 脚本里加 `export LANG=en_US.UTF-8`               |
> | 文件权限不足                   | crontab 用户的权限不够 | 检查脚本和日志文件的权限                         |
> | 时区不对                       | 服务器时区不是北京时间 | `timedatectl set-timezone Asia/Shanghai`         |

```python
from apscheduler.schedulers.asyncio import AsyncIOScheduler

scheduler = AsyncIOScheduler()

# 每 1 小时检查一次有变更的 FAQ
@scheduler.scheduled_job('interval', hours=1)
async def sync_faq_updates():
    # 1. 查 MySQL 中最近 1 小时更新的记录
    updated_faqs = await mysql_execute(
        "SELECT id, question, answer FROM faq WHERE updated_at >= NOW() - INTERVAL 1 HOUR"
    )
    
    # 2. 批量重新向量化并更新 Milvus
    for faq in updated_faqs:
        vector = await embedding_model.aembed_query(faq['question'])
        await milvus.upsert(
            collection_name="faq_vectors",
            data=[vector],
            ids=[faq['id']]
        )

scheduler.start()
```

> 触发时机：固定周期（每小时/每天凌晨）

---

#### 方式 3：消息队列（实时 + 解耦）

```
运营后台修改 FAQ
    ↓
写入 MySQL
    ↓
发送消息到 Kafka / RabbitMQ
    ↓
消费者监听到消息
    ↓
重新向量化 → 更新 Milvus → 清缓存
```

> 触发时机：准实时（秒级延迟），适合大厂大规模 FAQ

---

### 三、更新周期一般是多久？

| 场景                             | 推荐周期             | 原因                                 |
| -------------------------------- | -------------------- | ------------------------------------ |
| **高频问答（Top 100）**          | **实时**（手动触发） | 高频问答影响用户体验，改了要立刻生效 |
| **普通 FAQ**                     | **每小时 / 每天**    | 变化不频繁，定时同步够用             |
| **季节性 FAQ**（考试季、开学季） | **按需批量更新**     | 季节切换时一次性大批量更新           |
| **冷门 FAQ**                     | **不更新或删除**     | 很少被问到，不值得维护               |

### 实际项目经验值

```
高频FAQ（日访问>1000）：实时更新（手动触发）
中频FAQ（日访问10~1000）：每天凌晨同步
低频FAQ（日访问<10）：每周同步 / 考虑下线
```

---

### 四、完整更新流程（你们项目适用）

```
运营在后台修改 FAQ
    ↓
① 更新 MySQL（question/answer 字段 + updated_at 时间戳）
    ↓
② 重新生成向量（用嵌入模型对新的 question 做向量化）
    ↓
③ 更新 Milvus（upsert，用 faq_id 作为主键覆盖旧向量）
    ↓
④ 清除 Redis 缓存（让下次查询走最新数据）
    ↓
⑤ 记录更新日志（谁改的、改了什么、什么时候改的）
```

---

### 五、关键注意事项

#### 1. MySQL 和 Milvus 的一致性

```python
# ❌ 危险：先更新 Milvus，MySQL 更新失败 → 数据不一致
await milvus.upsert(...)
await mysql_update(...)  # 如果这里失败，Milvus 有新数据，MySQL 还是旧的

# ✅ 正确：先更新 MySQL（数据源），再更新 Milvus（索引）
await mysql_update(...)    # 数据源先更新成功
await milvus.upsert(...)    # 再更新索引
# 即使 Milvus 更新失败，下次定时任务还能补偿
```

#### 2. 向量必须重新生成

```python
# ⚠️ FAQ 的 question 改了，向量必须重新算！
# 不能只改 MySQL 里的文本，Milvus 里的向量还是旧的

# 旧向量是基于旧 question 算的
old_vector = embed("什么是RAG？")

# question 改成 "RAG是什么意思？" 后，必须重新算
new_vector = embed("RAG是什么意思？")  # ← 新向量！

# 用 faq_id 覆盖旧向量
milvus.upsert(data=[new_vector], ids=[faq_id])
```

#### 3. 缓存必须清除

```python
# ⚠️ 如果 Redis 缓存了旧答案，更新后必须清缓存
await redis.delete(f"faq:{faq_id}")
# 否则用户拿到的还是旧答案
```

---

### 六、面试话术

> 我们项目的 FAQ 更新采用**增量更新**策略，不用全量。触发方式有三种：一是运营在后台手动修改时实时触发，二是定时任务每小时检查 `updated_at` 字段同步有变更的记录，三是大规模更新时用消息队列异步处理。更新周期上，高频问答实时更新，普通 FAQ 每天凌晨同步，冷门 FAQ 按需更新。更新时注意三个点：MySQL 和 Milvus 的顺序是先数据源后索引、向量必须重新生成不能只改文本、Redis 缓存必须清除避免返回旧数据。

## MySQL 中更新 FAQ 的逻辑

---

### 一、增量更新（核心策略）

只更新有变化的记录，不全量覆盖。

### 表结构

```sql
CREATE TABLE faq (
    id INT PRIMARY KEY AUTO_INCREMENT,
    question VARCHAR(500) NOT NULL,
    answer TEXT NOT NULL,
    category VARCHAR(100),
    hit_count INT DEFAULT 0,        -- 命中次数（统计热度）
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    is_deleted TINYINT DEFAULT 0    -- 软删除标记
);
```

---

### 二、三种更新操作

#### 1. 新增 FAQ

```python
async def add_faq(question: str, answer: str, category: str):
    await mysql_execute(
        """INSERT INTO faq (question, answer, category) 
           VALUES (%s, %s, %s)""",
        (question, answer, category)
    )
```

#### 2. 修改 FAQ

```python
async def update_faq(faq_id: int, question: str, answer: str):
    await mysql_execute(
        """UPDATE faq 
           SET question=%s, answer=%s 
           WHERE id=%s AND is_deleted=0""",
        (question, answer, faq_id)
    )
```

> `updated_at` 字段会自动更新为当前时间（因为建表时设了 `ON UPDATE CURRENT_TIMESTAMP`）

#### 3. 软删除 FAQ（不真删）

```python
async def delete_faq(faq_id: int):
    await mysql_execute(
        "UPDATE faq SET is_deleted=1 WHERE id=%s",
        (faq_id,)
    )
```

> 用软删除而不是 `DELETE`，因为：万一删错了能恢复、保留历史记录方便审计

---

### 三、命中次数累加（统计热度）

用户每次命中某条 FAQ，`hit_count + 1`：

```python
async def increment_hit_count(faq_id: int):
    await mysql_execute(
        "UPDATE faq SET hit_count = hit_count + 1 WHERE id=%s",
        (faq_id,)
    )
```

> 作用：用 `hit_count` 排序找出高频 FAQ，高频的可以缓存到 Redis

---

### 四、查询时过滤已删除的

```python
async def get_faq(faq_id: int):
    return await mysql_execute(
        "SELECT * FROM faq WHERE id=%s AND is_deleted=0",
        (faq_id,)
    )

async def search_faq(keyword: str):
    return await mysql_execute(
        """SELECT * FROM faq 
           WHERE question LIKE %s AND is_deleted=0
           ORDER BY hit_count DESC""",
        (f"%{keyword}%",)
    )
```

---

### 五、更新周期

| FAQ 类型 | 更新方式             | 周期       |
| -------- | -------------------- | ---------- |
| 高频问答 | 运营后台手动修改     | 实时       |
| 普通 FAQ | 运营定期维护         | 每天/每周  |
| 过期 FAQ | 软删除               | 发现即删   |
| 热度统计 | `hit_count` 自动累加 | 每次查询时 |

---

### 六、面试话术

> 我们项目 FAQ 存在 MySQL 里，采用增量更新策略。新增、修改、删除都是针对单条记录操作，不全量覆盖。删除用软删除（`is_deleted` 字段标记），方便恢复和审计。每次用户命中 FAQ 时 `hit_count` 加 1 统计热度，用热度排序可以找出高频问答。更新周期上，高频问答由运营实时维护，普通 FAQ 每天或每周定期更新，过期内容软删除。整个更新逻辑就是标准的 CRUD，重点在于软删除和热度统计这两个设计。



## Milvus存储FAQ方案

### 一、完整架构图

```
用户提问："RAG是什么意思？"
    ↓
Embedding 模型将问题向量化
    ↓
Milvus 语义检索（用问题向量搜 FAQ 问题向量）
    ↓
返回 TopK 结果，带 id 元数据：[{"id": 5, "score": 0.92}, {"id": 12, "score": 0.85}]
    ↓
用 id 去mysql数据库查出完整答案
    ↓
返回给用户
```

---

### 二、为什么要这样拆分？

| 存储层              | 存什么                                          | 为什么不存一起                                    |
| ------------------- | ----------------------------------------------- | ------------------------------------------------- |
| **Milvus**          | 只存 FAQ 问题的向量 + id                        | Milvus 擅长向量检索，不擅长存大文本               |
| **MySQL / MongoDB** | 存 FAQ 的完整内容（question、answer、category） | 关系型/文档型数据库擅长存结构化数据，支持复杂查询 |

> 核心原则：**Milvus 只当搜索引擎，不当数据仓库**。文本存数据库，Milvus 只存向量和 id。

---

### 三、具体实现

#### 1. MySQL 存 FAQ 全量数据

```sql
CREATE TABLE faq (
    id INT PRIMARY KEY AUTO_INCREMENT,
    question VARCHAR(500),
    answer TEXT,
    category VARCHAR(100),
    hit_count INT DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
```

#### 2. Milvus 只存向量 + id 元数据

```python
from pymilvus import MilvusClient

client = MilvusClient(uri="http://localhost:19530")

# 建集合：只存 id + 向量 + 分类标签
client.create_collection(
    collection_name="faq_vectors",
    dimension=1024,  # 嵌入模型维度
    primary_field_name="faq_id",     # 用 MySQL 的 id 作为主键
    vector_field_name="embedding"
)

# 写入：从 MySQL 读 FAQ，向量化后写入 Milvus
faqs = mysql_query("SELECT id, question FROM faq WHERE is_deleted=0")

for faq in faqs:
    vector = embedding_model.embed_query(faq["question"])
    client.insert(
        collection_name="faq_vectors",
        data=[{
            "faq_id": faq["id"],     # ← 元数据：MySQL 主键
            "embedding": vector      # ← 只存向量
        }]
    )
```

#### 3. 查询时：先 Milvus 语义匹配，再用 id 查 MySQL

```python
async def search_faq(user_question: str):
    # ① 向量化用户问题
    query_vector = embedding_model.embed_query(user_question)
    
    # ② Milvus 语义检索，返回 id + 相似度分数
    results = client.search(
        collection_name="faq_vectors",
        data=[query_vector],
        limit=5,
        output_fields=["faq_id"]   # 只需要返回 id
    )
    
    # ③ 拿 id 去 MySQL 查完整答案
    faq_ids = [r["faq_id"] for r in results[0]]
    faqs = await mysql_execute(
        "SELECT id, question, answer, category FROM faq WHERE id IN (%s)" % ",".join(map(str, faq_ids))
    )
    
    return faqs
```

---

### 四、为什么不把 answer 也存到 Milvus？

| 方案                     | 优点                               | 缺点                                                         |
| ------------------------ | ---------------------------------- | ------------------------------------------------------------ |
| Milvus 存 answer         | 一次查询搞定，不用再查数据库       | ❌ Milvus 不适合存大文本，`VARCHAR` 有长度限制，改 answer 要重新向量化 |
| Milvus 只存 id           | Milvus 轻量，检索快                | 需要二次查询数据库（多一次 IO）                              |
| **Milvus 存 id（推荐）** | **各司其职，改 answer 不影响向量** | 二次查询可以用 Redis 缓存弥补                                |

> 关键点：**修改 answer 不需要重新向量化**——因为向量是基于 question 算的，answer 改了 MySQL 更新就行，Milvus 完全不用动。

---

### 五、加 Redis 缓存优化

二次查 MySQL 可以用 Redis 缓存，避免每次都查数据库：

```python
async def get_faq_by_ids(faq_ids: list):
    results = []
    missing_ids = []
    
    # ① 先查 Redis 缓存
    for faq_id in faq_ids:
        cached = await redis.get(f"faq:{faq_id}")
        if cached:
            results.append(json.loads(cached))
        else:
            missing_ids.append(faq_id)
    
    # ② 缓存未命中的，查 MySQL
    if missing_ids:
        db_results = await mysql_execute(
            "SELECT * FROM faq WHERE id IN (%s)" % ",".join(map(str, missing_ids))
        )
        # 回填 Redis
        for faq in db_results:
            await redis.set(f"faq:{faq['id']}", json.dumps(faq), ex=3600)
        results.extend(db_results)
    
    return results
```

---

### 六、完整查询流程（Milvus + MySQL + Redis）

```
用户提问
    ↓
① 向量化 → Milvus 检索 → 返回 faq_id 列表
    ↓
② 用 faq_id 查 Redis 缓存
    ├→ 命中缓存 → 直接返回答案
    └→ 未命中 → 查 MySQL
         ↓
    ③ MySQL 返回答案 → 回填 Redis
         ↓
    返回给用户
```

---

### 七、面试话术

> 是的，这就是我们 FAQ 模块的标准架构。Milvus 只存 FAQ 问题的向量和 faq_id 元数据，充当语义搜索引擎；MySQL 存 FAQ 的完整内容（question、answer、category 等）。查询时先用用户问题的向量在 Milvus 做语义匹配，拿到 TopK 的 faq_id，再用 id 去数据库查完整答案。这样做的好处是各司其职——Milvus 擅长向量检索不擅长存文本，数据库擅长存数据不擅长语义匹配。修改 answer 时只需要更新 MySQL，不用重新向量化，因为向量是基于 question 算的。为了弥补二次查询数据库的开销，可以加一层 Redis 缓存，高频 FAQ 直接缓存命中，不查数据库。

## QPS（Queries Per Second）

**每秒查询数**，衡量系统处理能力的核心指标——一秒钟能处理多少个请求。

---

### 一、举例

| QPS  | 含义                 |
| ---- | -------------------- |
| 10   | 每秒处理 10 个请求   |
| 100  | 每秒处理 100 个请求  |
| 1000 | 每秒处理 1000 个请求 |

> 你项目里 FAQ 模块如果 QPS=50，意味着每秒有 50 个用户同时在提问。

---

### 二、相关概念

| 指标       | 全称                    | 含义                   |
| ---------- | ----------------------- | ---------------------- |
| **QPS**    | Queries Per Second      | 每秒查询数             |
| **TPS**    | Transactions Per Second | 每秒事务数（含增删改） |
| **RT**     | Response Time           | 响应时间（毫秒）       |
| **并发数** | Concurrency             | 同时在线的请求数       |

### 三、它们之间的关系

```
QPS = 并发数 / 平均响应时间

例：100个并发请求，平均每个请求耗时 0.5 秒
QPS = 100 / 0.5 = 200
```

---

### 四、你们项目里的参考值

| 组件            | 大致 QPS            |
| --------------- | ------------------- |
| MySQL 简单查询  | 3000~5000           |
| Redis 缓存命中  | 50000~100000        |
| Milvus 向量检索 | 200~500             |
| LLM 生成回答    | 5~20（受 GPU 限制） |
| 整个 RAG 链路   | 5~15（瓶颈在 LLM）  |

> RAG 系统的 QPS 瓶颈通常在 **LLM 生成**这一步，不在检索。

## 最大吞吐量（Maximum Throughput）

**系统在单位时间内能处理的最大数据量或请求数**——衡量系统的"极限承压能力"。

---

一、一句话理解

> 吞吐量 = 系统在一段时间内**总共处理了多少**
> 最大吞吐量 = 系统在不崩溃的前提下**最多能处理多少**

---

### 二、和 QPS 的关系

| 指标           | 含义               | 关系         |
| -------------- | ------------------ | ------------ |
| **QPS**        | 每秒查询数         | 瞬时快照     |
| **吞吐量**     | 一段时间内总处理量 | QPS × 时间   |
| **最大吞吐量** | 不崩溃前提下的上限 | QPS 的天花板 |

```
吞吐量 = QPS × 持续时间

例：QPS=100，持续1小时
吞吐量 = 100 × 3600 = 360,000 个请求
```

---

### 三、举个例子

#### 例子 1：高速公路

```
高速公路有 4 个车道（并发数=4）
每辆车通过耗时 2 秒（响应时间=2s）

QPS = 4 / 2 = 2 辆/秒
1小时吞吐量 = 2 × 3600 = 7,200 辆

如果加到 8 个车道：
QPS = 8 / 2 = 4 辆/秒
最大吞吐量翻倍
```

#### 例子 2：你们 RAG 项目

```
LLM 生成回答平均耗时 3 秒（RT=3s）
GPU 只能同时跑 2 个请求（并发数=2）

QPS = 2 / 3 = 0.67
每小时吞吐量 = 0.67 × 3600 = 2,400 次问答

这就是这台机器的"最大吞吐量"
想提高？加 GPU → 并发数↑ → 吞吐量↑
```

---

### 四、最大吞吐量怎么测？

逐步加压，观察系统什么时候扛不住：

```
并发数:    1    5    10    20    50    100    200
QPS:      1    5    10    20    48    50     45   ← 100并发时QPS反而下降
RT(ms):  100  120   150   300   800  2000   5000  ← 响应时间暴涨
状态:     ✅    ✅    ✅    ✅    ⚠️    ❌     💥

拐点在并发=50左右 → 最大吞吐量 ≈ 48 QPS
```

> 加压到一定程度后 QPS 不再上升反而下降，响应时间开始暴涨——这个**拐点**就是最大吞吐量。

---

### 五、怎么提高最大吞吐量？

| 手段             | 做法                               | 适用于你们项目       |
| ---------------- | ---------------------------------- | -------------------- |
| **增加并发**     | 多加 GPU / 多开进程                | LLM 生成从并发 2 → 4 |
| **降低响应时间** | 用更快的模型 / 流式输出            | qwen3:4b 比 7b 快    |
| **缓存**         | 高频问题直接返回，不走 LLM         | FAQ 模块命中 Redis   |
| **异步**         | 非阻塞，一个请求等 IO 时处理另一个 | FastAPI + asyncio    |
| **负载均衡**     | 多台机器分摊请求                   | 多实例部署 + Nginx   |

---

### 六、面试话术

> 最大吞吐量是系统在不崩溃的前提下单位时间内能处理的最多请求数。它和 QPS 的关系是吞吐量等于 QPS 乘以持续时间，最大吞吐量就是 QPS 的天花板。测试方法是逐步增加并发数，观察 QPS 什么时候不再上升反而下降，那个拐点就是最大吞吐量。我们 RAG 项目的瓶颈在 LLM 生成那一步，单卡并发 2、响应时间 3 秒，最大吞吐量大概每小时 2400 次问答。想提高可以加 GPU 增加并发、用更小的模型降低响应时间、高频问题走 Redis 缓存绕过 LLM。