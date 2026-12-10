# 常规增删改查操作.sql 源码精讲

## 文件定位与前置知识

从 MySQL 的 SHOW DATABASES、SHOW TABLES 和 AUTO_INCREMENT 入手，练习 PostgreSQL 的系统目录、自增主键及增删改查。本脚本最后删表，应在独立练习库运行。以下假定默认 schema 为 public，表原先不存在。

对应原文件 `05-postgreSQL/常规增删改查操作.sql`。以下代码块从第一行到最后一行依次给出原文。

## 查看服务器上的数据库（L1–8）

```sql
-- 查询所有数据库的名字
SELECT datname
FROM pg_database
WHERE datistemplate = false
ORDER BY datname;


-- 创建表
```

pg_database 的 datname 来自数据库目录，datistemplate=false 排除模板，ORDER BY 使结果可重现。与 MySQL SHOW DATABASES 用途接近，具体可见范围仍由服务和权限决定。

**分步推演**

1. 假设目录有 postgres、eduagent、template0、template1
2. 筛掉两个模板
3. 按名称返回 eduagent、postgres

## 建立表和自动编号（L9–17）

```sql
CREATE TABLE demo_basic (
    -- SERIAL自增整数，相当于 MySQL的AUTO_INCREMENT
    id    SERIAL PRIMARY KEY,
    name  VARCHAR(50),
    score INT
);


-- 查看当前库所有表
```

SERIAL 让 id 有序列默认值，作用接近 MySQL AUTO_INCREMENT。PRIMARY KEY 使 id 非空且唯一。name 与 score 在此允许 NULL，也未约束分数范围。

**分步推演**

1. demo_basic 原先不存在
2. 建好表及主键约束
3. 表内行数为0，客户端只有 CREATE TABLE 状态

## 查看当前库的 public 表（L18–24）

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
ORDER BY table_name;


-- 插入数据
```

information_schema.tables 给出当前用户可见的对象，table_schema 用于筛 public，再按名字排序。MySQL 常用 SHOW TABLES 或以当前数据库名筛 table_schema。

**分步推演**

1. 假设 public 只有刚建好的 demo_basic
2. 结果为一行 demo_basic
3. 表内数据仍为空

## 一次批量插入并验收（L25–32）

```sql
INSERT INTO demo_basic (name, score)
VALUES ('小明', 80),
       ('小红', 90);
-- 查看数据
SELECT * FROM demo_basic ORDER BY id;


-- 更新数据
```

列清单将两个值组映射为 name、score，省略 id 让序列分配。MySQL 的批量 VALUES 写法相同。按 id 排序读取插入结果。

**分步推演**

1. 空表
2. 假设 id 从1开始，写入 (1,小明,80) 与 (2,小红,90)
3. SELECT 按该顺序返回两行

## 用条件限定修改对象（L33–41）

```sql
UPDATE demo_basic
SET score = 100
WHERE name = '小明';
-- 查看数据
SELECT * FROM demo_basic
WHERE name = '小明' ORDER BY id;


-- 删除数据
```

SET 只改 score，WHERE 按姓名找小明。MySQL 此处语法相同，若业务需要精确修改一人，应按唯一键定位。同名重复则都匹配。

**分步推演**

1. (1,小明,80) 命中
2. 改成 (1,小明,100)，小红90不变
3. 后续 SELECT 只展示小明那一条

## 删除指定行并检查余量（L42–46）

```sql
DELETE FROM demo_basic WHERE name = '小明';
SELECT * FROM demo_basic ORDER BY id;


-- 删除表
```

WHERE 限定删除范围，随后的 SELECT 查看剩余行。MySQL DELETE 同样逐行移除匹配记录。

**分步推演**

1. 两行
2. 删除小明后只剩 (2,小红,90)
3. SELECT 输出一行

## 移除整张表并复查目录（L47–50）

```sql
DROP TABLE demo_basic;
-- 查看当前库所有表
SELECT table_name FROM information_schema.tables
WHERE table_schema = 'public' ORDER BY table_name;
```

DROP 丢掉表及剩余数据，最后再次读取目录。普通 PostgreSQL DROP TABLE 可在事务中回滚，MySQL 普通持久表 DROP TABLE 通常隐式提交。

**分步推演**

1. 表仍有小红一行
2. DROP 后表对象和数据消失
3. 元数据结果不再列出 demo_basic

## 面试题

### 题 1 · 删掉小明后，小红的 id 会变成 1 吗？再插入会拿到几？

**面试官问法。** 按原脚本执行：L75–79 插入小明（id=1）、小红（id=2）；L96–98 把小明改成 100；L118 删除小明。此时 `SELECT * FROM demo_basic ORDER BY id` 返回什么？如果再执行一次 `INSERT INTO demo_basic (name, score) VALUES ('小刚', 70)`，新行的 id 是 1、2 还是 3？如果中间有一个事务插入了一行又回滚，下一行的 id 会补上这个空号吗？

**口述答案。** 删除后只剩小红，id 仍是 2，不会变成 1；主键不会因为删除而重排。再插入小刚时，序列继续往后分配，通常是 3；如果中间有回滚消耗过序列值，也可能是 4 或更大，不保证连续。`SERIAL` 的底层是序列，`DELETE` 不改序列，`ROLLBACK` 也不回退已经取走的 `nextval`。

**展开推导。**

1. L35 的 `id SERIAL PRIMARY KEY` 让 id 有一个关联序列，插入时由 `nextval` 分配；第一次插入小明得到 1，第二次小红得到 2。
2. L118 的 `DELETE ... WHERE name='小明'` 只删除匹配行，不会重新编号其他行；小红的主键保持 2。
3. 再插入时，序列的下一个值由序列当前状态决定，默认继续递增，所以通常是 3；它与表里现有最大 id 没有“补齐”关系。
4. 如果某个事务取了 3 又回滚，序列不会退回去；下一次插入会拿 4。序列的设计目标之一是并发下不重复，不是连续。

| 操作 | 表中 id | 序列下一个值 |
|---|---|---|
| 插入小明、小红 | 1、2 | 3 |
| 删除小明 | 只剩 2 | 3 |
| 再插入小刚 | 2、3 | 4 |
| 插入后回滚，再插入 | 2、4 | 5 |

**递进追问。**

**追问 1 · 如果想让 id 从 1 重新开始，怎么做？** 可以 `TRUNCATE demo_basic RESTART IDENTITY`（清空表并重置序列），或 `ALTER SEQUENCE ... RESTART WITH 1`。这两种都是显式的管理操作，和 `DELETE` 不同；`DELETE` 不会重置序列。

**追问 2 · 为什么不能把 id 连续当作“没有丢数据”的证据？** 序列值在事务回滚、并发插入、缓存/预分配等情况下都可能出现空号；空号只说明某个值被取过但没提交，不代表业务数据丢失。要检查数据完整性，应该看业务键和行数，而不是 id 是否连续。

**常见误答。** “删除一行后，后面的 id 会自动往前补，保持连续。” 不会，主键是稳定标识，数据库不会为了连续性重写其他行；重写还会破坏外键引用。这个误答在只看 `SELECT` 结果、没有观察序列时容易产生。

### 题 2 · 目标库里已经有 `demo_basic`，脚本会怎样？

**面试官问法。** 原脚本 L33 直接 `CREATE TABLE demo_basic (...)`，没有 `IF NOT EXISTS`；L136 直接 `DROP TABLE demo_basic`，没有 `IF EXISTS`。如果连接到一个已经有同名表的库，`CREATE` 会报什么？客户端会停下来还是继续执行后面的 INSERT/UPDATE/DELETE/DROP？如果客户端继续，旧表的数据会怎样？这套脚本为什么要求独立练习库？

**口述答案。** `CREATE` 会报 `42P07`（`duplicate_table`），因为同名表已经存在。是否继续取决于客户端：psql 默认在出错后继续执行后续语句（除非设置 `ON_ERROR_STOP`），所以后面的 INSERT/UPDATE/DELETE 可能作用在旧表上，最后的 `DROP TABLE` 会把旧表连同数据一起删掉。这就是脚本必须在独立练习库/独立 schema 运行的原因。

**展开推导。**

1. L33–38 的 `CREATE TABLE demo_basic` 没有存在性保护；目标 schema 里已有同名表时，PostgreSQL 拒绝创建，报 `42P07`。
2. 在显式事务里，这个错误会把事务置为 aborted，后续语句报 `25P02`，必须回滚；在 autocommit/psql 脚本里，每条语句可能是独立事务，错误只终止当前语句，客户端可能继续下一条。
3. 如果继续，L75 的 INSERT 会往旧表写数据；如果旧表列结构不匹配，INSERT 会再报错；如果恰好匹配，旧表会被修改。L118 的 DELETE 和 L136 的 DROP 也可能作用在旧表上，造成数据丢失。
4. 因此脚本假设“表原先不存在”，并在最后主动 DROP；它不是一个可以在任意库安全重跑的自包含迁移。

| 环节 | 已有同名表时 | 风险 |
|---|---|---|
| CREATE | `42P07` | 后续是否继续看客户端 |
| INSERT/UPDATE/DELETE | 可能作用在旧表 | 改错数据 |
| DROP | 删除旧表 | 数据丢失 |

**递进追问。**

**追问 1 · 加 `CREATE TABLE IF NOT EXISTS` 就安全了吗？** 只能避免“表已存在”的报错，不能保证旧表结构符合脚本预期；如果旧表缺列或多列，后续 INSERT/SELECT 仍会失败或写错。更稳妥的是使用独立 schema/数据库，或在脚本开头显式 `DROP TABLE IF EXISTS` 并确认目标。

**追问 2 · 怎样把练习隔离开？** 连接专门的练习数据库，或在专用 schema 里建表并设置 `search_path`；执行前确认当前库、schema 和表名都是练习对象。不要把带 `DROP TABLE` 的脚本指向生产库，也不要在未知 schema 里直接运行。

**常见误答。** “CREATE 失败后脚本一定整体停止，所以不会碰到旧表。” 这取决于客户端和错误处理配置；psql 默认可能继续执行后续语句。这个误答在 `ON_ERROR_STOP=1` 或事务包裹时看起来成立，换成默认 psql 脚本就失效。

## 验证记录

原脚本在独立 PGlite 内存库执行，确认插入后为小明80、小红90，更新查询返回小明100，删除后只剩小红90，最后目录中已无表。MySQL 部分用于语法与事务行为对照。
