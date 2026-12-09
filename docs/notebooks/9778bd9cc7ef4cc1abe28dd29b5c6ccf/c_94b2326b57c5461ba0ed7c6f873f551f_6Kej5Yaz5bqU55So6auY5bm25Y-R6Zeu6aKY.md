先给一张分层架构图，再看每一层的具体策略：

```
用户请求（高并发流量）
    ↓
【第0层】CDN / 静态化          —— 让流量根本不进机房
    ↓
【第1层】负载均衡（Nginx）      —— 把流量摊到多台机器
    ↓
【第2层】限流（网关/应用）      —— 超出承受能力的请求直接拒绝
    ↓
【第3层】多级缓存（本地+Redis） —— 80~95% 的请求在这里被挡掉
    ↓
【第4层】应用层异步（FastAPI）  —— IO 等待时不阻塞
    ↓
【第5层】数据库读写分离+连接池  —— MySQL 扛住剩下的流量
    ↓
【第6层】异步削峰（MQ）         —— 非核心逻辑异步执行
    ↓
【第7层】降级熔断               —— 兜底，系统挂了也能给用户答案
```

---

## 一、缓存层（最核心、收益最大）

高并发场景下，FAQ 的特点是**读多写少**（99% 读，1% 写），缓存是第一杀器。

### 1.1 Redis 缓存

```
请求 → Redis → 命中直接返回（毫秒级，单机 10 万 QPS）
       ↓ 未命中（<5%）
     MySQL → 回填 Redis
```

```python
async def get_faq_answer(question: str):
    # ① 先查缓存
    cached = await redis.get(f"faq:{hash(question)}")
    if cached:
        return cached  # 95% 的请求止步于此
    
    # ② 未命中，查 MySQL（加锁防击穿，见 1.3）
    async with lock(f"faq_lock:{hash(question)}"):
        # 双重检查：拿锁后再查一次缓存
        cached = await redis.get(f"faq:{hash(question)}")
        if cached:
            return cached
        
        faq = await mysql_query(question)
        # ③ 回填缓存，TTL 加随机抖动防雪崩
        await redis.set(f"faq:{hash(question)}", faq, 
                        ex=3600 + random.randint(0, 600))
        return faq
```

### 1.2 本地缓存（进程内缓存）

Redis 虽快但仍有网络开销（1~2ms），本地缓存（内存字典）是纳秒级。**热点中的热点**（如 Top 100 高频 FAQ）放本地缓存：

```python
from cachetools import LRUCache
import json

# 进程内 LRU 缓存，最多存 1000 条
local_cache = LRUCache(maxsize=1000)

async def get_faq(question: str):
    key = hash(question)
    # 第一层：本地缓存（纳秒级）
    if key in local_cache:
        return local_cache[key]
    
    # 第二层：Redis（毫秒级）
    cached = await redis.get(f"faq:{key}")
    if cached:
        local_cache[key] = cached
        return cached
    
    # 第三层：MySQL
    ...
```

**三级缓存效果**：

| 层级     | 延迟     | 承接流量占比 |
| -------- | -------- | ------------ |
| 本地缓存 | ~0.001ms | 50%+         |
| Redis    | ~1-2ms   | 40%+         |
| MySQL    | ~10-50ms | <5%          |

### 1.3 缓存三大问题及对策

| 问题         | 场景                                          | 解决方案                                                     |
| ------------ | --------------------------------------------- | ------------------------------------------------------------ |
| **缓存穿透** | 查询根本不存在的 FAQ，每次都打到 MySQL        | ① 缓存空值 `redis.set(key, "", ex=60)`；② 布隆过滤器先判断“可能存在” |
| **缓存击穿** | 某个热点 key 过期瞬间，大量请求同时打到 MySQL | ① 互斥锁：只允许一个线程回源，其他等待；② 热点 key 逻辑过期不删除 |
| **缓存雪崩** | 大批 key 同一时刻过期，MySQL 瞬间被打爆       | ① TTL 加随机抖动；② Redis 集群高可用；③ 多级缓存兜底         |

**布隆过滤器防穿透**：

```python
# 系统启动时把所有 FAQ 的 key 放进布隆过滤器
bloom = BloomFilter(capacity=1000000, error_rate=0.001)
for faq_id in all_faq_ids:
    bloom.add(f"faq:{faq_id}")

# 查询前先过滤：布隆过滤器说不存在，直接返回，不查 MySQL
async def get_faq(faq_id: int):
    if f"faq:{faq_id}" not in bloom:
        return None  # 一定不存在，直接挡掉
    ...  # 正常走缓存/数据库
```

### 1.4 缓存预热

凌晨低峰期提前把高频 FAQ 灌进缓存，避免早高峰第一波请求全部穿透到 MySQL：

```python
# crontab: 0 6 * * * 每天早上6点预热
async def cache_warmup():
    # 取 Top 500 高频 FAQ
    hot_faqs = await mysql_query(
        "SELECT * FROM faq ORDER BY hit_count DESC LIMIT 500"
    )
    for faq in hot_faqs:
        await redis.set(f"faq:{faq['id']}", json.dumps(faq), ex=7200)
```

---

## 二、数据库层优化

### 2.1 读写分离

FAQ 是典型读多写少，用一主多从，写走主库，读走从库：

```
              ┌→ 从库1 ←── 读请求（FAQ查询）
写请求 → 主库 ─┼→ 从库2 ←── 读请求（统计查询）
  (写入少)     └→ 从库3 ←── 读请求（FAQ查询）
```

```python
# 根据操作类型路由数据源
async def execute_sql(sql: str, params):
    if sql.strip().upper().startswith("SELECT"):
        conn = await read_pool.acquire()   # 从库
    else:
        conn = await write_pool.acquire()  # 主库
    ...
```

### 2.2 索引优化

```sql
-- 高频查询字段必须建索引
ALTER TABLE faq ADD INDEX idx_question (question(100));  -- 前缀索引，VARCHAR(500)太长
ALTER TABLE faq ADD INDEX idx_hit_count (hit_count);     -- 排序用
ALTER TABLE faq_hit_log ADD INDEX idx_time_faq (hit_time, faq_id); -- 联合索引，避免回表
```

> ⚠️ `LIKE '%关键词%'` 这种前置通配符无法走索引，高频搜索场景应该换 ES 全文索引或分词后走倒排表。

### 2.3 连接池

数据库连接建立是重操作（TCP三次握手+认证，几十ms），高并发下必须复用：

```python
pool = await aiomysql.create_pool(
    host="127.0.0.1", db="edu_rag",
    minsize=5,      # 最小保持 5 个连接，随时可用
    maxsize=20,     # 最大 20 个，防止 MySQL 连接数被打爆
)
```

> 不用连接池：1000 并发 = 1000 个连接 → MySQL `max_connections`（默认151）直接拒绝服务。

---

## 三、应用层异步

### 3.1 异步框架

同步框架（Flask/Django）每个请求占一个线程/进程，200 并发就顶不住；异步框架（FastAPI）单进程可扛数千并发：

```python
# FastAPI + aiomysql：等待数据库响应时，事件循环去处理其他请求
@app.get("/faq/search")
async def search_faq(q: str):
    faq = await get_faq_from_cache(q)      # await 期间可以处理别的请求
    return faq
```

### 3.2 并行聚合

一次问答要查 Redis + Milvus + MySQL，能并行的就并行：

```python
# ❌ 串行：总耗时 = 5 + 20 + 10 = 35ms
cache_result = await check_cache(q)
milvus_result = await milvus_search(q)
mysql_result = await mysql_query(q)

# ✅ 并行：总耗时 = max(5, 20, 10) = 20ms
cache_result, milvus_result, mysql_result = await asyncio.gather(
    check_cache(q),
    milvus_search(q),
    mysql_query(q),
)
```

---

## 四、异步削峰（消息队列）

**核心思想**：把非核心逻辑从主链路剥离，用户请求只做最重要的事。

```
用户提问（主链路，必须快）
    ↓
① 缓存/Milvus 查答案 → 返回给用户          ← 用户拿到答案，链路结束
    
【后台异步，用户无感知】
    ↓
② 命中日志写入 MQ（Kafka/RabbitMQ）
    ↓
③ 消费者慢慢处理：hit_count+1、统计高频、更新热度
```

```python
# 主链路：只发消息，不写库（微秒级 vs 毫秒级）
async def answer_question(q: str):
    answer = await get_answer(q)
    await mq.publish("faq_hits", {"q": q, "time": now()})  # 异步记录
    return answer

# 消费者：后台慢慢消费日志，批量入库
async def consume_hits():
    while True:
        msgs = await mq.consume("faq_hits", batch=100)  # 攒100条
        await mysql_batch_insert("faq_hit_log", msgs)    # 批量写入
```

> 高峰期每秒 1000 次提问，如果每次都同步写日志表，MySQL 写入压力就是 1000 QPS；走 MQ 削峰后，消费者按自己的节奏批量入库，主链路完全不受影响。

---

## 五、限流（保护自身）

超出系统承受能力的流量，宁可拒绝也不能让系统崩掉（雪崩效应）。

### 5.1 三种常见算法

| 算法             | 原理                           | 特点                        |
| ---------------- | ------------------------------ | --------------------------- |
| **固定窗口计数** | 每秒最多 N 个请求              | 简单，但窗口边界可能放行 2N |
| **滑动窗口**     | 任意连续1秒内最多 N 个         | 更精确                      |
| **令牌桶**       | 匀速生成令牌，请求拿令牌才能过 | ✅ 允许一定突发流量，最常用  |

### 5.2 Redis + Lua 分布式限流（多实例共享计数）

```python
# 令牌桶限流：每个用户每秒最多 5 次提问
LUA_SCRIPT = """
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local current = tonumber(redis.call('INCR', key))
if current == 1 then
    redis.call('EXPIRE', key, 1)
end
return current <= limit
"""

async def is_allowed(user_id: str) -> bool:
    return await redis.eval(LUA_SCRIPT, 1, f"rate:{user_id}", 5)
```

### 5.3 分层限流

```
Nginx 层：IP 限流（防爬虫/CC攻击）
   ↓
网关层：全局限流（系统总 QPS 上限，如 1000）
   ↓
应用层：用户级限流（单用户每秒 5 次）
```

---

## 六、负载均衡 + 水平扩展

单机有上限，就多上几台：

```
              ┌→ 应用实例1 (FastAPI + Milvus客户端)
Nginx ────────┼→ 应用实例2
  (轮询/权重)  └→ 应用实例3
       ↓
  共享层：Redis、MySQL、Milvus（多节点）
```

```nginx
# nginx.conf：加权轮询
upstream faq_backend {
    server 10.0.0.1:8000 weight=3;   # 机器配置好，多分担
    server 10.0.0.2:8000 weight=1;
    server 10.0.0.3:8000 backup;     # 备机，主挂了自动顶上
}
```

> 扩容原则：应用无状态（随时加机器），状态全部放到共享层（Redis/DB）。

---

## 七、降级与熔断（兜底）

### 7.1 服务降级

系统压力大时，**主动砍掉非核心功能，保住核心链路**：

```
正常：用户提问 → FAQ命中检查 → Milvus检索 → Rerank → LLM生成 → 返回
                    ↓ 大促/故障时降级
降级：用户提问 → FAQ命中检查 → 命中返回缓存答案
                              → 未命中返回"请联系人工客服"   ← 砍掉 LLM/精排
```

```python
async def answer(q: str):
    # 熔断器打开时，直接走降级逻辑
    if circuit_breaker.is_open("llm"):
        faq = await get_faq_from_cache(q)
        if faq:
            return faq
        return "当前咨询人数较多，稍后为您解答，或联系人工客服"
    
    ...  # 正常链路
```

### 7.2 熔断器

下游（LLM API）出错率超阈值时，直接“跳闸”，不再调用，快速失败：

```python
class CircuitBreaker:
    def __init__(self, fail_threshold=10, reset_timeout=60):
        self.fail_count = 0
        self.is_open = False
        ...
    
    async def call(self, func, *args):
        if self.is_open:
            raise ServiceUnavailable()  # 不调下游，直接失败
        try:
            result = await func(*args)
            self.fail_count = 0
            return result
        except Exception:
            self.fail_count += 1
            if self.fail_count > self.fail_threshold:
                self.is_open = True  # 跳闸！
```

### 7.3 超时控制

每个环节设超时上限，防止慢请求拖垮整个系统：

```python
answer = await asyncio.wait_for(llm_generate(q), timeout=10)  # LLM 最多等10秒
```

---

## 八、向量检索层（Milvus）优化

FAQ 语义匹配那一路的高并发优化：

| 策略                    | 说明                                                         |
| ----------------------- | ------------------------------------------------------------ |
| **热门 query 结果缓存** | 用户问题高度重复（"怎么报名”每天上千次），把 `query → 检索结果` 整体缓存，命中就不查 Milvus |
| **相似 query 归一化**   | 同义问法先做归一化（如去掉标点/语气词），减少缓存 key 数量   |
| **分区**                | 按学科/分类分区，检索只扫对应分区                            |
| **批量检索**            | 多个请求攒批合并成一次 batch search，提升吞吐                |
| **索引选型**            | IVF_SQ8 平衡内存和速度；HNSW 换取最高查询 QPS                |

---

## 九、策略优先级总结

| 优先级 | 策略                      | 解决什么          | 收益             |
| ------ | ------------------------- | ----------------- | ---------------- |
| 🥇 P0   | 多级缓存（本地+Redis）    | 读压力            | 挡掉 90%+ 请求   |
| 🥇 P0   | 限流                      | 自我保护          | 防止系统被打崩   |
| 🥈 P1   | 异步削峰（MQ）            | 写压力+主链路延迟 | 主链路只做核心事 |
| 🥈 P1   | 读写分离+连接池           | DB 压力           | 读能力翻倍       |
| 🥈 P1   | 缓存预热+防穿透/击穿/雪崩 | 缓存可靠性        | 保证缓存体系稳定 |
| 🥉 P2   | 负载均衡+水平扩展         | 总体容量          | 线性扩容         |
| 🥉 P2   | 异步框架（FastAPI）       | 连接效率          | 单机并发 ×10     |
| 🥉 P2   | 降级熔断+超时             | 故障隔离          | 依赖挂了系统不挂 |

---

## 十、面试话术

> FAQ 系统高并发优化我按七层来讲。**第一层缓存**：FAQ 读多写少，用本地缓存加 Redis 做多级缓存，能挡掉 90% 以上的请求，同时要做好防穿透（空值缓存+布隆过滤器）、防击穿（互斥锁）、防雪崩（TTL 加随机抖动）三个点，还要做定时预热。**第二层数据库**：读写分离加索引优化加连接池。**第三层应用**：FastAPI 异步框架，多个数据源查询用 gather 并行。**第四层异步削峰**：命中日志、热度统计这些非核心逻辑走消息队列，主链路只做查答案。**第五层限流**：Nginx、网关、应用三级限流，Redis 加 Lua 实现分布式令牌桶。**第六层水平扩展**：应用无状态化，Nginx 负载均衡多实例部署。**第七层兜底**：对 LLM 这类下游依赖做熔断降级，故障时返回缓存答案或提示语，并给每个环节设超时。整体思路就是：**先让请求尽量不到数据库（缓存），来了也能被摊开（负载均衡），超了就拒绝（限流），慢的逻辑异步做（MQ），挂了也有兜底（降级）**。