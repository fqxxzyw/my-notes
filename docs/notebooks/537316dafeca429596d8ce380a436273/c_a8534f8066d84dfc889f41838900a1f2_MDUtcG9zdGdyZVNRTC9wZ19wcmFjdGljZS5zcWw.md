# pg_practice.sql 源码精讲：从 MySQL 的 UPSERT 到 PostgreSQL 的 JSONB 与触发器

这份脚本在数据库里建立一张会员练习表。先把 Alice 作为学生写入，按资料中的城市查询她，再提交同一个用户名、不同角色的候选行。最后只保留一行 Alice，角色变成教师，首次生成的主键和原资料仍在。本文内嵌完整 SQL，可按原码行号独立阅读。

## 一、读前准备

- **在哪执行。** 原文件是 `05-postgreSQL/pg_practice.sql`，共有 180 行、8 条顶层 SQL。它直接面向 PostgreSQL，没有 Python 调用入口，也不创建数据库。先连接一个可清空练习表的数据库。L3 会删除已有的 `demo_members`。
- **MySQL 的库名与 PostgreSQL 的 schema。** MySQL 常写 `USE eduagent_practice`，随后写 `demo_members`。在 PostgreSQL，客户端先连接 `eduagent_practice` 数据库，库里还可以有 `public` 等 schema。假定本练习的 `search_path` 是 `public`，文中的表即 `public.demo_members`。若路径不同，未限定的名字可能指向另一个 schema。
- **先认准两种身份。** `id` 是行的 UUID 主键，`username` 是防止同一用户名写入两次的唯一键。本脚本按 `username` 决定更新哪一行，恰好用两种键解释“为什么新到的 Alice 数据不会换掉旧主键”。
- **先分清默认值与触发器。** 默认值负责填补插入时省略的列。已有行更新时，本脚本靠 `BEFORE UPDATE` 触发器重写 `updated_at`。两处都取 `NOW()`，在 PostgreSQL 中它固定为事务开始时间。脚本未声明事务边界，由执行方式决定八条语句是否共用一个事务。

主推演假定初始库里没有本示例的对象，写入和更新分别自动提交，并以 UTC+08:00 显示时间。为便于比对，下面用三项**假设值**。实际 UUID 和时钟由数据库产生。

| 记号 | 假设值 |
|---|---|
| A | `550e8400-e29b-41d4-a716-446655440000`，首次插入的 UUID |
| T1 | `2026-12-10 09:00:00+08`，首次插入事务的开始时间 |
| T2 | `2026-12-10 09:05:00+08`，UPSERT 事务的开始时间 |

原始 SQL 按行号顺序分布在下方八个讲解段落中，拼接这些原码块即可得到完整原文件。

## 二、按执行顺序精讲与推演

### 1. L1 · 为当前数据库启用 UUID 扩展

原码块覆盖 L1–2，包含所属注释和空行。

```sql
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

```

**执行前。** 当前数据库还没有登记 `uuid-ossp`，Alice 与练习表都未出现。

**为什么写在最前。** L6 的默认表达式依赖扩展提供的 `uuid_generate_v4()`。如果先执行 L4–18，且路径上找不到该函数，建表就会失败。扩展名含连字符，L1 用双引号把 `uuid-ossp` 作为一个标识符。数据库服务器需要提供该扩展，执行角色也要有安装权限。 `IF NOT EXISTS` 处理的是扩展已经装过的情况。

**执行后与返回值。** 当前数据库登记扩展并可解析其 UUID 函数。此处没有调用 UUID 函数，也没有 Alice 数据。客户端收到 `CREATE EXTENSION` 命令状态，无结果集。已存在时会跳过创建，客户端可能显示提示。

**MySQL 对照。** MySQL 可直接调用内置 `UUID()`。如果要用与本例相同的随机 v4 UUID 策略，可以由应用生成 v4 并传给 MySQL。MySQL 的 `UUID()` 生成的是 v1，不能用它推断这里的随机 UUID 行为。[PostgreSQL uuid-ossp](https://www.postgresql.org/docs/18/uuid-ossp.html)

### 2. L3 · 清掉上一次练习留下的表

```sql
DROP TABLE IF EXISTS demo_members;
```

**执行前。** 首次运行时没有 `demo_members`，所以没有 Alice 行。重跑时，上一轮可能有 `(A, alice, teacher)` 以及挂在表上的触发器。

**为什么这样写。** `DROP TABLE` 删除整个表对象。 `IF EXISTS` 让第一次运行可以继续到 L4。重跑时，旧数据、表上的约束、索引及触发器都会随表删除。独立定义的 `demo_touch_updated_at()` 和 L1 的扩展可继续存在，所以后面 L33 用 `CREATE OR REPLACE`。

**执行后与返回值。** 两种起始状态都收敛到“表不存在”。回查 Alice 会遇到表不存在，和“表存在但查到零行”是不同状态。客户端收到 `DROP TABLE` 状态，无结果集。

**MySQL 对照。** 同样写 `DROP TABLE IF EXISTS demo_members;`。不过 MySQL 8.4 的普通持久表 DROP 会隐式提交，后续 `ROLLBACK` 无法恢复刚删的表。在 PostgreSQL 中，可在显式事务中回滚这个普通 DROP。MySQL 的原子 DDL 和应用可以回滚 DDL 是两回事。[MySQL 隐式提交语句](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html)

### 3. L4–18 · 创建会员表并把规则交给数据库

```sql
CREATE TABLE demo_members (
    -- UUID做为主键
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    username VARCHAR(64) NOT NULL UNIQUE, -- 用户名
    role VARCHAR(16) NOT NULL CHECK
        -- 角色 CHECK枚举约束类型
        (role IN ('student','teacher','admin')),
    -- 激活状态 布尔类型
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    profile JSONB, -- 用户信息，josn格式
    -- 创建数据时间戳
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- 更新数据时间戳
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

**执行前。** 表不存在。L4 创建表名，L6–17 定义列，L18 结束列清单并提交这条建表命令给数据库解析。此时约束与默认表达式开始可用，默认值会在实际插入行时计算。

| 原码 | 列 | 为什么这样声明 | L100 首次插入 Alice 时怎么取值 |
|---|---|---|---|
| L6 | `id UUID PRIMARY KEY DEFAULT uuid_generate_v4()` | 用 UUID 作为稳定行标识，主键保证非空、唯一。插入省略 id 时才调用生成函数。 | 省略，生成 A |
| L7 | `username VARCHAR(64) NOT NULL UNIQUE` | 用户名最长 64 字符，必须有值且不能重复。这条唯一性规则就是 L162 选择冲突的依据。 | 显式传入 `alice` |
| L8–10 | `role VARCHAR(16) NOT NULL CHECK (...)` | 既拒绝 NULL，也拒绝 `owner` 等未经许可的角色。这里只允许 `student`、`teacher`、`admin`。单独的 CHECK 通常不会把未知的 SQL 三值结果当成失败，故保留 NOT NULL。 | 显式传入 `student` |
| L12 | `is_active BOOLEAN NOT NULL DEFAULT TRUE` | 新会员默认启用。显式传 NULL 会违反约束，省略列才会用默认值。 | `true` |
| L13 | `profile JSONB` | 将城市与标签等可变字段作为可查询的 JSONB 值保存。该列可空，也未声明默认对象。 | SQL 字符串被解析为 JSON 对象 |
| L15 | `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` | 保存创建时刻。会话时区影响显示的偏移，列不保留输入时使用的时区名称。 | T1 |
| L17 | `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()` | 新建行先获得初始更新时间，之后靠 L65–82 的触发器维护更新。 | T1 |

**执行后与返回值。** 表及其约束存在，行集为 `[]`，还没有 Alice。客户端收到 `CREATE TABLE` 状态，无结果集。

**MySQL 对照。** 同一个练习表可按下列方式建。UUID 由应用传入，目的是让两个数据库都能用同一个示例 UUID A。MySQL 的 `BOOLEAN` 是整数类型别名，此处加 `CHECK (is_active IN (0, 1))` 表达与本练习相近的取值范围。两种时间列用法类似，但请按各库会话时区和取值范围处理。

```sql
-- MySQL 8.4，用于对照，运行在独立的 MySQL 练习库
CREATE TABLE demo_members (
    id CHAR(36) PRIMARY KEY,
    username VARCHAR(64) NOT NULL UNIQUE,
    role VARCHAR(16) NOT NULL CHECK (role IN ('student','teacher','admin')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE CHECK (is_active IN (0, 1)),
    profile JSON,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
```

MySQL 也可选 `BINARY(16)`，写入时用 `UUID_TO_BIN(...)`，展示时用 `BIN_TO_UUID(...)`。示例显式挑了二进制排序规则，便于推演精确大小写匹配。实际迁移要核对原库 collation，尤其是 MySQL 不区分大小写的排序规则可能把 `alice` 和 `Alice` 判为同一用户名。

### 4. L33–47 · 定义触发器函数，写出“更新一行前要做什么”

原码块覆盖 L19–47，包含所属注释和空行。

```sql

-- ============================================================
-- 函数名称: demo_touch_updated_at
-- 函数类型: 触发器函数 (Trigger Function)
-- 功能说明: 自动更新 updated_at 字段的时间戳
--           当表中的数据发生 UPDATE 操作时，此函数会被触发器调用，
--           自动将 updated_at 字段设置为当前系统时间，
--           无需在业务代码中手动维护更新时间。
-- 使用方式: 需配合触发器使用，示例：
--           CREATE TRIGGER trg_demo_members_updated_at
--           BEFORE UPDATE ON demo_members
--           FOR EACH ROW
--           EXECUTE PROCEDURE demo_touch_updated_at();
-- ============================================================
CREATE OR REPLACE FUNCTION demo_touch_updated_at()
    -- 声明返回类型为 TRIGGER（触发器），表示这是一个触发器函数
    RETURNS TRIGGER AS $$
BEGIN
    -- NEW 是 PL/pgSQL 中的特殊变量，代表即将更新的新行数据（行级触发器专用）
    -- 将新行的 updated_at 字段设置为当前时间（含时区信息）
    -- NOW() 等价于 CURRENT_TIMESTAMP，返回事务开始时的当前时间戳
    NEW.updated_at = NOW();

    -- 返回修改后的新行数据，数据库将使用此行执行实际的 UPDATE 操作
    -- 若返回 NULL，则该次 UPDATE 操作会被取消（不执行更新）
    RETURN NEW;
END;
-- LANGUAGE plpgsql: 指定使用 PL/pgSQL 过程语言（PostgreSQL 的过程化扩展语言）
$$ LANGUAGE plpgsql;
```

**执行前。** 表是空的。首次运行没有这个函数，重跑时可能已有同名、同参数签名的定义。L28–31 的 `CREATE TRIGGER` 是注释示例，不属于执行语句。

| 原码 | 执行含义 |
|---|---|
| L33、L35 | 定义无显式参数的 `demo_touch_updated_at()`，返回类型为 `TRIGGER`。行数据由触发器协议传入，调用方无需传 username。 `AS $$` 开始以美元引号包住的函数体。 |
| L36、L45、L47 | `BEGIN ... END` 是 PL/pgSQL 过程块。它使用触发它的事务，没有开启新的数据库事务。结束的 `$$` 关掉正文，`LANGUAGE plpgsql` 选择解析语言。 |
| L40 | 触发器被调用时，`NEW` 是准备写入的完整行，已经包含 UPDATE 的赋值。把它的 `updated_at` 改成当前事务的开始时间。 |
| L44 | 把改好的行交回数据库更新流程。在这种逐行 BEFORE UPDATE 触发器里，若返回 NULL，数据库会跳过当前这行的更新。它不会取消该语句可能涉及的其他行。 |

**执行后与返回值。** 函数定义已保存，Alice 尚未插入。创建函数的客户端状态是 `CREATE FUNCTION`，无结果集。此时函数体没有收到 `NEW`。到最后一条 UPSERT 更新 Alice 时，函数才会收到 `NEW.role=teacher, NEW.updated_at=T1`，改好 `NEW.updated_at=T2` 再返回。

**MySQL 对照。** 本例的 MySQL 触发器可以把赋值直接写进 `CREATE TRIGGER`，无需先定义一个返回行的独立函数。下一节给出完整写法。

### 5. L65–82 · 把函数挂到表的逐行 UPDATE 事件上

原码块覆盖 L48–82，包含所属注释和空行。

```sql


-- ============================================================
-- 触发器名称: trg_demo_updated_at
-- 触发器类型: 行级 BEFORE UPDATE 触发器（Row-Level Trigger）
-- 功能说明: 监听 demo_members 表的 UPDATE（更新）操作，
--           在每行数据真正被写入【之前】，自动调用触发器函数
--           demo_touch_updated_at()，由该函数将 NEW.updated_at
--           设置为当前系统时间，实现 updated_at 字段的自动维护，
--           无需在业务代码中手动传入更新时间。
-- 执行流程: UPDATE 语句执行 -> 触发本触发器 -> 调用触发器函数
--           -> 函数修改 NEW.updated_at 并返回 NEW
--           -> 数据库使用修改后的新行完成实际的更新写入
-- ============================================================

-- 创建触发器，并命名为 trg_demo_updated_at
-- （触发器名称必须唯一，建议按 trg_表名_用途 命名，便于识别）
CREATE TRIGGER trg_demo_updated_at

-- 指定触发时机与目标表：
-- BEFORE UPDATE -> 在更新操作实际写入磁盘之前触发
-- ON demo_members -> 将触发器绑定到 demo_members 表上
-- 说明：选择 BEFORE 而非 AFTER 的原因是，
--       只有 BEFORE 触发器允许在函数中修改 NEW 行的数据，
--       这样函数里对 updated_at 的修改才会被真正写入数据库
BEFORE UPDATE ON demo_members

-- 指定触发粒度与要执行的函数：
-- FOR EACH ROW -> 行级触发器，每更新一行数据就调用一次函数
--   （对比：FOR EACH STATEMENT 为语句级触发器，无论影响多少行
--     整条语句只触发一次，但无法访问 NEW/OLD 行数据）
-- EXECUTE FUNCTION -> 指定触发时调用的函数为 demo_touch_updated_at()
--   （PostgreSQL 11+ 推荐使用 EXECUTE FUNCTION 写法；
--     旧写法 EXECUTE PROCEDURE 仍然兼容，二者效果等价）
FOR EACH ROW EXECUTE FUNCTION demo_touch_updated_at();
```

**执行前。** 表和函数都已存在，表里仍无 Alice。函数本身没有事件来源。

**为什么三部分都需要。** L65 给触发器命名，方便从表的元数据查找。L73 决定目标与时机，`ON demo_members` 绑定目标表，`BEFORE UPDATE` 让函数能改动尚未落入该行更新的 `NEW`。L82 的 `FOR EACH ROW` 使每条被更新的记录各调用一次函数，`EXECUTE FUNCTION` 指定前一步保存的函数。如果 UPDATE 命中零行，逐行触发器调用零次。

**执行后与返回值。** 表元数据多出 `trg_demo_updated_at`，行数仍为 0。返回 `CREATE TRIGGER` 状态，无结果集。首次 INSERT Alice 时不会跑这个 UPDATE 触发器，到冲突转为 UPDATE 时才跑。

**MySQL 对照。** 效果接近的一个 MySQL 8.4 写法如下。MySQL 直接给 `NEW` 赋值，无需写 `RETURN NEW`。如果只想覆盖“其他列的值确实变了”这类更新，也可为列声明 `ON UPDATE CURRENT_TIMESTAMP(6)`。它和这里的逐行触发器有区别，例如原脚本重复把 `teacher` 写成 `teacher`，UPDATE 分支仍会触发时间赋值。

```sql
CREATE TRIGGER trg_demo_updated_at
BEFORE UPDATE ON demo_members
FOR EACH ROW SET NEW.updated_at = CURRENT_TIMESTAMP(6);
```

[PostgreSQL 触发器行为](https://www.postgresql.org/docs/18/trigger-definition.html) · [MySQL 触发器语法](https://dev.mysql.com/doc/refman/8.4/en/trigger-syntax.html) · [MySQL 自动更新时间列](https://dev.mysql.com/doc/refman/8.4/en/timestamp-initialization.html)

### 6. L100–126 · 插入学生 Alice 并立即取回 UUID

原码块覆盖 L83–126，包含所属注释和空行。

```sql

-- ============================================================
-- 操作类型: INSERT（插入数据）
-- 功能说明: 向 demo_members 表插入一条新用户记录，
--           用户名为 alice，角色为 student，
--           并在 profile 字段中存储 JSONB 格式的扩展信息
-- 省略字段: id、is_active、created_at、updated_at 均未出现在
--           列名列表中，因为建表时已为它们定义了 DEFAULT 默认值，
--           数据库会自动填充，无需在 INSERT 中手动指定：
--           id          -> DEFAULT uuid_generate_v4() 自动生成 UUID 主键
--           is_active   -> DEFAULT TRUE 自动置为激活状态
--           created_at  -> DEFAULT NOW() 自动记录创建时间
--           updated_at  -> DEFAULT NOW() 自动记录更新时间
-- ============================================================

-- INSERT INTO 表名 (列名列表)：指定目标表以及要赋值的列
-- 列的顺序与下方 VALUES 中的值一一对应
INSERT INTO demo_members (username, role, profile)

-- VALUES 子句：按顺序提供各列的插入值
VALUES (
    -- username: 用户名，建表时声明了 NOT NULL + UNIQUE，
    --           插入重复值会触发唯一约束冲突报错
    'alice',
    -- role: 角色，受 CHECK 约束限制，
    --       只能是 'student' / 'teacher' / 'admin' 之一
    'student',
    -- profile: JSONB 类型的用户扩展信息字段
    -- 传入一个合法的 JSON 字符串，PostgreSQL 会自动将其
    -- 解析并存储为二进制 JSON 格式（JSONB），
    -- 与普通 JSON 类型相比，JSONB 支持索引和更高效的查询
    -- 注意：JSON 文本整体必须用【单引号】包裹（SQL 标准字符串），
    --       其内部的键和字符串值才使用双引号
    '{"city":"上海","tags":["java","spring"]}'
)

-- RETURNING 子句（PostgreSQL 特有扩展，其他数据库大多不支持）:
-- 作用类似于"插入 + 立即查询"：INSERT 成功执行后，
-- 立即返回新插入行中指定字段的值。
-- 典型用途：获取由数据库自动生成的主键 id（此处为
-- DEFAULT uuid_generate_v4() 生成的 UUID），
-- 应用代码（如 MyBatis、JDBC）可直接拿到该值做后续关联操作，
-- 无需再额外执行一次 SELECT 查询，一条语句即可完成，保证原子性
RETURNING id, username;
```

**执行前。** 表存在且为空，UPDATE 触发器已挂好。

1. **L100、L103–117** 决定赋值映射。列顺序是 `username, role, profile`，所以 L106 的 `alice` 是用户名，L109 的 `student` 是角色，L116 的整个 SQL 字符串进入 profile。外层单引号界定 SQL 字符串，内部双引号界定 JSON 键和字符串。目标列是 JSONB，故数据库会解析内容，若 JSON 写坏则本次插入失败。
2. **继续展开省略项。** `id` 生成 A，`is_active` 补 true，两个时间都取 T1。约束识别 `student` 合法、`alice` 未占用。这里发生 INSERT，更新触发器不运行。
3. **L126** 从真正写入的行投影 `id, username`。调用方因此能直接拿到数据库生成的主键。结果能在事务内取得，最终持久化仍要等提交成功。

| 时点 | id | username | role | is_active | profile | created_at | updated_at |
|---|---|---|---|---|---|---|---|
| 执行前 | — | — | — | — | 表为空 | — | — |
| 执行后 | A | alice | student | true | `{"city":"上海","tags":["java","spring"]}` | T1 | T1 |

**语句返回。** 一行 `(A, 'alice')`。数据库列类型依次为 `uuid`、`varchar`。角色、资料与时间已经写入，只是它们不在本次返回列里。

**MySQL 对照。** MySQL 8.4 的 INSERT 没有这里的 `RETURNING id, username`。应用可以预生成 A 并随插入发送，因此插入成功后已持有主键。若要看到数据库最终保存的列，再按 A 查询，可按需要放在同一事务中。 `LAST_INSERT_ID()` 用于自增整数场景，无法取回任意 UUID。

```sql
INSERT INTO demo_members (id, username, role, profile)
VALUES ('550e8400-e29b-41d4-a716-446655440000', 'alice', 'student',
        JSON_OBJECT('city', '上海', 'tags', JSON_ARRAY('java', 'spring')));
SELECT id, username FROM demo_members
WHERE id = '550e8400-e29b-41d4-a716-446655440000';
```

[PostgreSQL INSERT](https://www.postgresql.org/docs/18/sql-insert.html) · [MySQL 8.4 INSERT](https://dev.mysql.com/doc/refman/8.4/en/insert.html)

### 7. L129–134 · 按城市筛选并同时观察 JSONB 值与文本

原码块覆盖 L127–134，包含所属注释和空行。

```sql


SELECT username,
       profile ->> 'city' AS city, --文本字符串
       profile -> 'tags' AS tags_json, -- json字符串
       profile ->> 'tags' AS tags_str --文本字符串
FROM demo_members
WHERE profile ->> 'city' = '上海';
```

**执行前。** 唯一一行是 Alice/student，资料有城市和两个标签。此处可按 `FROM → WHERE → SELECT` 的逻辑阅读，便于手推。

1. **L133** 以 `demo_members` 为输入行集。
2. **L134** 从每行的 `profile` 取出 `city` 并转成 SQL 文本。Alice 得到 `上海`，比较结果为真，所以保留该行。若 profile 是 SQL NULL 或缺少 `city` 键，结果是 SQL NULL，比较得到未知，该行被 WHERE 排除。
3. **L129–132** 从命中行读取原 username，再产出三个列。 `AS` 只给本次结果命名，表结构和 profile 都不变。

| 原码 | 返回列 | Alice 的值 | PostgreSQL 返回类型 |
|---|---|---|---|
| L129 | username | `alice` | `varchar` |
| L130 | city | `上海` | `text` |
| L131 | tags_json | JSON 数组 `["java", "spring"]` | `jsonb` |
| L132 | tags_str | 内容为 `["java", "spring"]` 的一整段字符串 | `text` |

**执行后与返回值。** 返回上表描述的 1 行、4 列。Alice 仍是 student，时间仍为 T1/T1。某些客户端将最后两列显示成同一串字符，但 JSONB 数组还可以继续取下标，如 `(profile -> 'tags') ->> 0` 得 `java`。 `tags_str` 若要按下标取 JSON 元素，需重新解析成 JSON。可以用 `pg_typeof(profile -> 'tags')` 和 `pg_typeof(profile ->> 'tags')` 检查差别。

**MySQL 对照。** PostgreSQL 这段使用顶层键名 `'city'`。MySQL 写的是 JSON 路径 `'$.city'`。用 `JSON_EXTRACT` 取得 JSON，再按需要 `JSON_UNQUOTE` 得 SQL 字符串。数组的显示空白和驱动解码类型可能不同，可按值类型检验。

```sql
SELECT username,
       JSON_UNQUOTE(JSON_EXTRACT(profile, '$.city')) AS city,
       JSON_EXTRACT(profile, '$.tags') AS tags_json,
       JSON_UNQUOTE(JSON_EXTRACT(profile, '$.tags')) AS tags_str
FROM demo_members
WHERE JSON_UNQUOTE(JSON_EXTRACT(profile, '$.city')) = '上海';
```

[PostgreSQL JSON 运算符](https://www.postgresql.org/docs/18/functions-json.html) · [MySQL JSON 类型及查询](https://dev.mysql.com/doc/refman/8.4/en/json.html)

### 8. L152–180 · 用同一个用户名插入或更新

原码块覆盖 L135–180，包含所属注释和空行。

```sql

-- ============================================================
-- 操作类型: INSERT ... ON CONFLICT（UPSERT，插入或更新二合一）
-- 功能说明: 尝试向 demo_members 表插入一条记录（alice / teacher），
--           若 username 已存在（命中 UNIQUE 唯一约束产生冲突），
--           则不报错回滚，而是转为对该已有行执行 UPDATE，
--           将其 role 更新为本语句想要插入的新值 'teacher'。
--           这种"不存在则插入、存在则更新"的写法称为 UPSERT，
--           优点：单条语句原子完成，可替代"先 SELECT 判断、
--           再决定 INSERT 还是 UPDATE"的多步写法，
--           并避免并发场景下"检查-再写入"的竞态问题。
-- ============================================================

-- INSERT INTO ... VALUES: 标准插入语句，先尝试插入新行
-- username='alice'，role='teacher'
-- （id / is_active / profile / created_at / updated_at 省略，
--   由建表时的 DEFAULT 默认值自动填充）
INSERT INTO demo_members (username, role)
VALUES ('alice', 'teacher')

-- ON CONFLICT（PostgreSQL 特有的 UPSERT 语法）:
-- 冲突处理子句，"捕获"插入时可能发生的唯一约束冲突，
-- 使其不再以报错中断事务，而是走后面的分支逻辑
-- (username): 冲突目标，指定依据哪个唯一约束判断冲突；
--   建表时声明了 username ... NOT NULL UNIQUE，
--   当待插入行的 username 与表中已有行重复时，即命中该冲突
--   （注意：冲突目标必须与表上的唯一约束/唯一索引对应，否则报错）
ON CONFLICT (username)

-- DO UPDATE: 冲突发生时采取的动作 —— 转为更新已存在的那一行
--   （对比：DO NOTHING 表示冲突时直接放弃本次插入，静默跳过）
-- SET role = EXCLUDED.role: 把已有行的 role 更新为"新值"
--   EXCLUDED 是 PostgreSQL 提供的特殊虚拟表（伪表），
--   代表"因冲突而被排除（excluded）的那条待插入新行"，
--   即本语句 VALUES 中 ('alice','teacher') 的值；
--   此处 EXCLUDED.role = 'teacher'，写法上等价于
--   DO UPDATE SET role = 'teacher'，但使用 EXCLUDED 引用
--   更通用、无需重复书写字面值，尤其适合参数化/批量插入场景
    DO UPDATE SET role = EXCLUDED.role

-- RETURNING 子句（PostgreSQL 特有扩展）:
-- 无论本次实际执行的是 INSERT（新插入）还是 UPDATE（冲突后更新），
-- 均返回受影响行的 username 和 role 字段，
-- 应用代码可据此直接拿到最终生效的数据，
-- 无需再额外执行一次 SELECT 查询，保证操作的原子性
RETURNING username, role;
```

**参数从哪来。** L152–153 的列清单只有 `username, role`，对应 `('alice', 'teacher')`。这条命令有两条可能路径，取决于写入时唯一索引是否认出 `alice` 已存在。数据库会判断实际冲突，没有应用侧“先查一次再决定”的时间窗口。

| 原码 | 数据库用它做什么 |
|---|---|
| L152–153 | 构造待插入行。id 可生成新 UUID B，激活默认 true，profile 默认 SQL NULL，创建与更新时间默认 T2。B 是另一枚假设 UUID。 |
| L162 | 按 `username` 推断可以判定冲突的唯一索引。本表由 L7 的 UNIQUE 提供。若移除此约束且没有匹配的唯一索引，语句会报 `42P10`。 |
| L173 | 命中冲突时，将已有行的 `role` 设成候选行的 `EXCLUDED.role`，即 `teacher`。赋值目标只有 role，候选行的其他值不会覆盖原行。 |
| L180 | 从实际完成写入的行取 `username, role`。新插入和冲突更新都能返回这两个值，单看结果集无法区分走了哪个分支。 |

#### 路径 A：沿原脚本执行，Alice 已存在

从上一节延续，已有行的 id 是 A，角色是 student，资料是上海及两个标签。

1. **候选行准备。** 读取 L153 的字面量，构造 `(B, alice, teacher, true, NULL, T2, T2)`。这个候选 UUID B 即使已经生成，也没有因此变成存储行的主键。
2. **冲突识别。** L162 按 `username='alice'` 与 L7 的唯一索引找到旧行 A，执行 L173。更新把旧行复制为待写行，只有角色先变为 teacher。触发器收到的 `OLD.role` 是 student，`NEW.role` 是 teacher，此时 `NEW.updated_at` 还是从旧行带来的 T1。
3. **逐行触发。** 因为本次执行 UPDATE，L73、L82 触发函数一次。L40 改 `NEW.updated_at` 为 T2，L44 让数据库继续以这份 `NEW` 完成写入。
4. **投影返回列。** L180 得一行 `('alice', 'teacher')`，两列都是 `varchar`。表中仍只有一个用户名为 alice 的行。

| 字段 | 更新前的真实行 | 候选插入行 | 更新后真实行 |
|---|---|---|---|
| id | A | B | A |
| username | alice | alice | alice |
| role | student | teacher | teacher |
| is_active | true | true | true，沿用旧值 |
| profile | `{"city":"上海","tags":["java","spring"]}` | SQL NULL | 原 JSONB，仍能按上海筛到 |
| created_at | T1 | T2 | T1 |
| updated_at | T1 | T2 | T2，由更新触发器写入 |

#### 路径 B：在步骤 5 后直接运行这条 UPSERT，Alice 尚不存在

为了隔离分支，假设跳过 L100–134，表已建好且为空，UPSERT 在 T2 开始。

1. `('alice','teacher')` 关联的列与默认值同上，候选行仍为 `(B, alice, teacher, true, NULL, T2, T2)`。
2. 用户名唯一索引没有命中，候选行直接插入。 `BEFORE UPDATE` 没有 UPDATE 行可处理。两个时间相同，原因是它们都从 INSERT 默认值取得 T2。
3. 返回也是 `('alice','teacher')`。实际表从零行变为一行，主键为 B，profile 为 SQL NULL。此时再运行 L129–134，WHERE 结果为未知，返回 **0 行**。

| 情况 | 最终 id | 最终 role | 最终 profile | created_at / updated_at | 触发器调用 |
|---|---|---|---|---|---|
| A：已有 Alice | A | teacher | 保留上海与标签 | T1 / T2 | 1 次 |
| B：尚无 Alice | B | teacher | SQL NULL | T2 / T2 | 0 次 |

**失败路径。** 若 L153 改成 `('alice','owner')`，候选行违反 L8–10 的 CHECK，实测报 `23514`，无返回行，Alice 原角色保持。 `ON CONFLICT (username)` 只处理选定唯一目标的冲突，它不会把非法角色转换成更新。

**MySQL 对照。** Voyage 天气工具用唯一键接住重复写入。会员表也是同一思路。下面用 MySQL 8.4 的候选行别名 `incoming` 对照 `EXCLUDED`，用应用提供的 B 对照 PostgreSQL 生成的候选 UUID。假设 B 没有碰到其他主键。MySQL 的 `ON DUPLICATE KEY UPDATE` 可以由主键或任一唯一索引触发，无法像 L162 一样显式指定 `username`。这里另查用户名以读回最终字段。

```sql
INSERT INTO demo_members (id, username, role)
VALUES ('550e8400-e29b-41d4-a716-446655440001', 'alice', 'teacher') AS incoming
ON DUPLICATE KEY UPDATE role = incoming.role;
SELECT username, role FROM demo_members WHERE username = 'alice';
```

使用上面已创建的 MySQL 更新触发器时，已有 Alice 的角色和更新时间会更新，原 UUID、资料仍保留。缺 Alice 时会插入带 B 的新行，UPDATE 触发器不会运行。在同一事务内更新后读取，可以拿到自己写入的结果。 `SELECT` 这条单独的命令也解释了它与 PostgreSQL 同条语句 `RETURNING` 的差别。

[PostgreSQL 冲突目标与 RETURNING](https://www.postgresql.org/docs/18/sql-insert.html) · [MySQL 冲突更新和候选行别名](https://dev.mysql.com/doc/refman/8.4/en/insert-on-duplicate.html)

## 三、时间戳推演：明明五分钟后改，为什么两个时间还能一样？

这两种情况都从空表插入 Alice/student，再在实际时钟到 09:05 时执行冲突更新。只改变事务边界。

| 执行方式 | 插入语句执行 | UPSERT 执行 | 触发器中的 `NOW()` | 最终 `created_at` / `updated_at` |
|---|---|---|---|---|
| 两次分别提交 | 09:00 开始第一个事务 | 09:05 开始第二个事务 | `09:05:00+08` | `09:00:00+08` / `09:05:00+08` |
| 同一个事务 | 09:00 开始事务并插入 | 同一事务内 09:05 执行，最后一并提交 | `09:00:00+08` | `09:00:00+08` / `09:00:00+08` |

L40 确实执行了赋值，第二种情况只是把相同时间写回去。PostgreSQL 若需要当前语句开始时间，可以选 `statement_timestamp()`，若需要取到调用瞬间的实际时钟，可以选 `clock_timestamp()`。先确定业务定义，再换函数。

在 MySQL 8.4，`NOW()` 或 `CURRENT_TIMESTAMP` 使用当前语句开始时间。对照写法中的触发器随 UPSERT 语句取值，同一事务内的两条分开提交给服务器的语句在 09:00、09:05 执行时，可以分别写下这两个时刻。移植时要单独验证这项时钟语义。

[PostgreSQL 当前时间函数](https://www.postgresql.org/docs/18/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT) · [MySQL NOW()](https://dev.mysql.com/doc/refman/8.4/en/date-and-time-functions.html#function_now)

## 四、贴着源码做面试题

下面的题都从本文件的真实初始数据出发。A、B、T1、T2 沿用前文记号；PostgreSQL 分支按 L1–180 的语义推演，其中 `23514`、`42P10`、JSONB/text 返回类型、已有/空表两种初始状态与时间戳已在第五节记录实测，JSON null、角色未变化等分支按运算符和触发器语义推演；MySQL 分支按 8.4 手册推演，未在 MySQL 服务上执行。每题先给结论，再沿原码走到具体行，最后改一个条件验证答案会不会变。

### 面试题 1 · 已有 alice/student，再写 alice/teacher，最后留下的是 A 还是 B？

**面试官问法。** 表里已经有 L100–126 插入的 Alice：

| id | username | role | is_active | profile | created_at | updated_at |
|---|---|---|---|---|---|---|
| A | alice | student | true | `{"city":"上海","tags":["java","spring"]}` | T1 | T1 |

现在在 T2 执行 L152–180：

```sql
INSERT INTO demo_members (username, role)
VALUES ('alice', 'teacher')
ON CONFLICT (username)
DO UPDATE SET role = EXCLUDED.role
RETURNING username, role;
```

请说出执行后 Alice 这一行的 `id`、`role`、`profile`、`created_at`、`updated_at`，以及这条语句返回什么。候选行里由默认值生成的 UUID B 去哪了？

**口述答案。** 这条语句返回一行 `('alice', 'teacher')`。表里仍然只有 id 为 A 的那一行：`role` 变成 `teacher`，`profile`、`is_active`、`created_at` 都保留旧值，`updated_at` 被触发器改成 T2。B 只是候选行在冲突前生成的 id；冲突后 DO UPDATE 没有把 id 写进旧行，所以 B 被丢弃，不会出现在表里。判断依据是 L162 用 `username` 找到冲突，L173 只赋值 `role`，L40 的触发器再补 `updated_at`。

**展开推导。**

1. **先构造候选行。** L152–153 只给了 `username, role`，其余列取默认值：`id` 调用 `uuid_generate_v4()` 得到 B，`is_active` 为 true，`profile` 为 SQL NULL，两个时间都取候选行的 `NOW()`，即 T2。候选行是 `(B, alice, teacher, true, NULL, T2, T2)`。
2. **再判断冲突。** L162 的 `ON CONFLICT (username)` 让数据库去推断 L7 的 `UNIQUE` 唯一索引。索引里已有 `alice`，对应旧行 A，冲突命中。候选行不会插入，转入 L173。
3. **DO UPDATE 以旧行为底。** L173 的赋值清单只有 `role = EXCLUDED.role`。`EXCLUDED` 是候选行，所以新值取 `teacher`；id、profile、created_at 都不在 SET 里，沿用旧行 A 的值。此时触发器拿到的 `OLD` 是 `(A, alice, student, true, 上海资料, T1, T1)`，`NEW` 是旧行改掉 role 后的 `(A, alice, teacher, true, 上海资料, T1, T1)`。
4. **触发器覆盖时间。** L73/L82 的 `BEFORE UPDATE ... FOR EACH ROW` 调用 L40，把 `NEW.updated_at` 改成当前事务的开始时间 T2，L44 返回 `NEW`。`created_at` 没有被触发器改，仍是 T1。
5. **RETURNING 取实际写入行。** L180 返回 `username, role`，即 `('alice', 'teacher')`。INSERT 和 UPDATE 两条路径返回的列相同，单看这一行无法判断走的是哪条。

| 字段 | 更新前 | 候选行（EXCLUDED） | 更新后 |
|---|---|---|---|
| id | A | B | A |
| username | alice | alice | alice |
| role | student | teacher | teacher |
| is_active | true | true | true，沿用旧值 |
| profile | 上海资料 | SQL NULL | 原 JSONB，未变 |
| created_at | T1 | T2 | T1 |
| updated_at | T1 | T2 | T2，触发器写入 |

**递进追问。**

**追问 1 · 如果表是空的，同一条语句会怎样？** 空表时唯一索引里没有 `alice`，候选行直接插入。B 成为真实主键，profile 是 SQL NULL，`created_at` 和 `updated_at` 都是 T2，`BEFORE UPDATE` 一次也不触发。`RETURNING` 仍是 `('alice', 'teacher')`。此时再跑 L129–134，WHERE 的 `profile ->> 'city'` 得到 SQL NULL，比较结果为未知，返回 **0 行**。同一个 RETURNING 结果对应两种完全不同的表状态，单看返回值无法区分。

**追问 2 · 把 `profile = EXCLUDED.profile` 也加进 L173 的 SET 会怎样？** 冲突路径仍然保留 A、T1、T2 和 `role = teacher`，但 profile 被候选行的 SQL NULL 覆盖，上海和两个标签丢失；L129–134 的 WHERE 不再命中，返回 0 行。`EXCLUDED` 能提供哪些值，不等于 SET 会写哪些值。同理，候选行默认的 `is_active = true` 也不会覆盖旧行的 false，因为 SET 没写它。

**常见误答。** “UPSERT 会把候选行整行覆盖到旧行，所以 profile 变成 NULL、id 变成 B。” 这个结论只在 SET 里显式写了这些列时成立。比如 L173 改成 `DO UPDATE SET role = EXCLUDED.role, profile = EXCLUDED.profile`，profile 才会被候选行的 SQL NULL 覆盖；再写 `id = EXCLUDED.id`，主键才会变成 B。候选行的默认值只负责把候选行填完整，不会自动参与 UPDATE 的赋值。

### 面试题 2 · 把 role 改成 owner，或删掉 username 的 UNIQUE，UPSERT 分别在哪一步失败？

**面试官问法。** 仍从已有 Alice/student 开始。做两个独立的改动，每次都只改一个条件，其他保持原样：

- 改动甲：L153 的 `'teacher'` 改成 `'owner'`，语句仍是 L152–180 的 UPSERT。
- 改动乙：先执行 `ALTER TABLE demo_members DROP CONSTRAINT demo_members_username_key;`，再执行原 UPSERT。

请分别说出：报错发生在解析、构造候选行、冲突判断还是更新阶段？SQLSTATE 是什么？Alice 原来的行有没有被改动？如果把整段放进 `BEGIN ... COMMIT`，报错后哪些结果还能保留？

**口述答案。** 甲在候选行的 CHECK 校验阶段失败，报 `23514`（`check_violation`），不会进入 L173 的 UPDATE 分支，Alice 仍是 student，触发器不跑。乙在语句分析阶段就失败，报 `42P10`，因为 `ON CONFLICT (username)` 找不到可推断的唯一/排除约束，语句根本没有执行，Alice 也不变。两者放进显式事务后都会把事务置为 aborted：后续语句报 `25P02`，要 `ROLLBACK` 整个事务，或事先设 `SAVEPOINT` 后 `ROLLBACK TO SAVEPOINT` 才能继续；失败语句本身没有留下可提交的改动。

**展开推导。**

改动甲：

1. L62–64 的 CHECK 只允许 `student`、`teacher`、`admin`。候选行 `(B, alice, owner, true, NULL, T2, T2)` 在角色列上不满足 `role IN (...)`，数据库报 `23514`。
2. 这个错误不是 username 唯一索引上的冲突，`ON CONFLICT (username)` 没有机会把语句转成 UPDATE。即使唯一索引先被探测到 `alice`，非法的 `owner` 也不能被“洗白”成一次合法更新。
3. 语句结束，没有行被插入或更新。Alice 的 role 仍是 student，profile、created_at、updated_at 都不变，`BEFORE UPDATE` 不触发。`RETURNING` 没有结果行。

| 时点 | id | username | role | profile | created_at / updated_at |
|---|---|---|---|---|---|
| 执行前 | A | alice | student | 上海资料 | T1 / T1 |
| 执行后 | A | alice | student | 上海资料 | T1 / T1 |

改动乙：

1. L7 的 `UNIQUE` 是 username 上唯一的冲突仲裁规则。执行 `DROP CONSTRAINT demo_members_username_key` 后，这个唯一索引随约束一起删除。
2. L162 的 `ON CONFLICT (username)` 需要在分析阶段推断一个匹配的唯一或排除约束。找不到时直接报 `42P10`：`there is no unique or exclusion constraint matching the ON CONFLICT specification`。
3. 这是分析阶段的错误，语句没有进入执行器，没有读行、没有构造可提交的候选行，也没有触发任何触发器。Alice 原行不变。

注意：给 username 加一个**普通**索引不能替代 UNIQUE。普通索引能加速查询，但推断 `ON CONFLICT (username)` 需要唯一或排除约束；单靠普通索引仍然报 `42P10`。用 `ON CONFLICT ON CONSTRAINT demo_members_username_key` 则会在约束名解析时报 `42704`（`undefined_object`），因为约束已经不存在。

显式事务里，错误会污染整个事务。下面两条路径的区别就是“哪些结果还能保留”：

```sql
-- 路径一：整个事务回滚
BEGIN;
UPDATE demo_members SET is_active = false WHERE username = 'alice';
INSERT INTO demo_members (username, role)
VALUES ('alice', 'owner')
ON CONFLICT (username) DO UPDATE SET role = EXCLUDED.role;  -- 23514
SELECT 1;  -- 25P02，当前事务已中止
ROLLBACK;  -- 前面那条 is_active=false 也一起撤销

-- 路径二：保存点回滚，保留保存点之前的改动
BEGIN;
UPDATE demo_members SET is_active = false WHERE username = 'alice';
SAVEPOINT before_upsert;
INSERT INTO demo_members (username, role)
VALUES ('alice', 'owner')
ON CONFLICT (username) DO UPDATE SET role = EXCLUDED.role;  -- 23514
ROLLBACK TO SAVEPOINT before_upsert;
COMMIT;  -- is_active=false 保留，Alice 的 role 仍是 student
```

`42P10` 的事务行为相同：报错后事务进入 aborted 状态，必须先回滚到保存点或整个事务。应用不能吞掉异常后继续在同一个事务里执行下一条语句。

**递进追问。**

**追问 1 · 删掉 UNIQUE 后，把 L162 改成 `ON CONFLICT (id)`，再执行 `('alice', 'teacher')` 会怎样？** id 的主键还在，`ON CONFLICT (id)` 能推断主键索引。候选 id 是新生成的 B，主键不冲突，于是直接 INSERT。由于 username 已经没有唯一约束，表里出现第二行 alice：`(B, alice, teacher, true, NULL, T2, T2)`。`RETURNING` 仍返回 `('alice', 'teacher')`，但这次是真的插入了新行。这个追问说明：冲突目标选错，不一定报 `42P10`，也可能静默写进重复业务键。

如果 UNIQUE 还在，只把目标改成 `(id)`，候选 B 不冲突，INSERT 会继续，然后在 username 唯一索引上撞到旧 Alice，报 `23505`，而不是走更新。

**追问 2 · 报错后能否直接再执行一条正确的 UPSERT？** 不能。PostgreSQL 在语句错误后把整个事务标记为 aborted，后续任何语句，包括正确的 UPSERT 和 `SELECT`，都报 `25P02`，直到 `ROLLBACK` 或 `ROLLBACK TO SAVEPOINT`。这也是为什么应用层要把“捕获异常”和“回滚事务”绑定在一起。

**常见误答。** “`ON CONFLICT (username)` 会捕获这条 INSERT 的所有错误，所以 owner 也会走 DO UPDATE。” 实际上它只处理 username 这个唯一索引上的冲突；CHECK、NOT NULL、外键、其他唯一键的错误照常抛出。这个误答在 role 合法、只有 username 冲突时看起来成立，一旦加上 owner 或第二个唯一键就失效。

### 面试题 3 · Alice 的 profile 用 `->` 和 `->>` 取，返回的值和类型差在哪？

**面试官问法。** 表里是 L100 写入的 Alice，profile 为 `{"city":"上海","tags":["java","spring"]}`。执行 L129–134 的 SELECT。请分别说出下面四个表达式的值和 `pg_typeof` 类型：

```sql
profile -> 'city'
profile ->> 'city'
profile -> 'tags'
profile ->> 'tags'
```

再解释 L134 的 `WHERE profile ->> 'city' = '上海'` 为什么选中她。

**口述答案。** `->` 返回 `jsonb`，`->>` 返回 `text`。city 两列分别是 jsonb 字符串 `"上海"`（带 JSON 引号）和 text `上海`（不带引号）；tags 两列分别是 jsonb 数组 `["java", "spring"]` 和内容相同的 text。WHERE 用的是 `->>`，拿到 text 后和 `'上海'` 做文本比较，结果为 true，所以 Alice 入选。若用 `->`，右边要写成合法的 JSON 值 `'"上海"'` 才能比较。

**展开推导。**

1. L133 的行源是 `demo_members`，当前只有 Alice 一行。
2. L130 对 profile 取 `->> 'city'`：先按键取 JSONB 值，再转成 SQL text，得到 `上海`。
3. L131 取 `-> 'tags'`：返回 JSONB 数组，客户端显示为 `["java", "spring"]`。
4. L132 取 `->> 'tags'`：把整个数组序列化成 text，显示内容一样，但类型是 text；它不能再直接按下标取元素。
5. L134 对同一行的 profile 做 `->> 'city'`，得到 `上海`，与 `'上海'` 相等，WHERE 为 true。

| 表达式 | Alice 的值 | `pg_typeof` | 能否继续做 JSON 运算 |
|---|---|---|---|
| `profile -> 'city'` | `"上海"` | `jsonb` | 能 |
| `profile ->> 'city'` | `上海` | `text` | 不能，需转回 jsonb |
| `profile -> 'tags'` | `["java", "spring"]` | `jsonb` | 能，如 `-> 0` |
| `profile ->> 'tags'` | `["java", "spring"]` | `text` | 不能直接取下标 |

补充：`(profile -> 'tags') ->> 0` 得到 `java`，类型 text；`(profile ->> 'tags') ->> 0` 会报 `42883`，因为左边已经是 text，没有 `text ->> integer` 运算符。`pg_typeof` 可以把这两列的差别直接查出来。JSONB 还会规范化空白和键顺序，客户端显示可能和输入串不完全一样。

**递进追问。**

**追问 1 · 把 Alice 的 profile 改成 `{"tags":["java","spring"]}`，缺 city，L134 还选她吗？** 不选。`profile -> 'city'` 和 `profile ->> 'city'` 都返回 SQL NULL；`NULL = '上海'` 的结果是 unknown，WHERE 只保留结果为 true 的行。`profile ? 'city'` 返回 false，`jsonb_typeof(profile -> 'city')` 返回 SQL NULL。

**追问 2 · 如果 city 的值是 JSON null，即 `{"city":null,...}`，`->` 和 `->>` 各返回什么？L134 选她吗？** `profile -> 'city'` 返回 JSONB 的 `null`，不是 SQL NULL；`profile ->> 'city'` 把 JSON null 转成 SQL NULL。L134 仍然不选她，因为比较结果是 unknown。区别在诊断：`profile -> 'city' IS NULL` 为 false（JSON null 不是 SQL NULL），`profile ->> 'city' IS NULL` 为 true，`profile ? 'city'` 为 true，`jsonb_typeof(profile -> 'city')` 返回 `'null'`。缺键、JSON null、SQL NULL 在 WHERE 里都不命中，但中间值不同；如果用 `->` 配合 `IS NULL` 做判断，JSON null 会被漏掉。

**追问 3 · 如果 profile 本身是 SQL NULL 呢？** `->` 和 `->>` 都返回 SQL NULL，`?` 返回 NULL，L134 不选。`profile -> 'city' IS NULL` 为 true。此时无法区分“没有 profile”和“有 profile 但缺 city”，要区分就得先判断 `profile IS NULL`，或看 `jsonb_typeof(profile)`。

**常见误答。** “`-> 'city'` 返回的就是不带引号的上海，和 `->>` 一样。” 不对：`->` 保留 JSON 类型，字符串值在显示时带双引号，类型是 jsonb；`->>` 才转成 SQL text。这个误答在只看客户端显示、或拿 `->` 的结果直接和 `'上海'` 比较时暴露：后者会把 `'上海'` 当 jsonb 字面量解析，报 `22P02`，除非写成 `'"上海"'`。

### 面试题 4 · 09:00 插入、09:05 更新，为什么同一事务里两个时间还会相等？

**面试官问法。** 从空表开始，实际时钟 09:00 执行 L100 的 INSERT，09:05 执行 L152–180 的 UPSERT，把 Alice 从 student 改成 teacher。分两种执行方式：

- 方式甲：两条语句分别自动提交，即两个事务。
- 方式乙：09:00 先 `BEGIN`，执行 INSERT；事务不提交，09:05 在同一事务里执行 UPSERT；09:06 `COMMIT`。

请分别写出最终的 `created_at` 和 `updated_at`，并说明触发器里的 `NOW()` 取的是哪个时刻。再问：如果 09:05 在方式乙的事务里执行一条 SELECT，看到的是什么？

**口述答案。** 方式甲：`created_at = 09:00`，`updated_at = 09:05`。方式乙：两个都是 09:00，虽然 UPDATE 实际在 09:05 执行；因为 PostgreSQL 的 `NOW()` 等于 `transaction_timestamp()`，取事务开始时间，L40 只是把 09:00 又写了一遍。方式乙在 09:05 的 SELECT 能看到自己未提交的 teacher 和新时间，但其他会话在 COMMIT 之前看不到。

**展开推导。**

1. 方式甲的第一个事务从 09:00 开始，L69/L71 的默认值都取 09:00，插入后是 `(A, alice, student, 上海资料, 09:00, 09:00)`，提交。
2. 09:05 第二个事务开始，UPSERT 命中 username 冲突，L173 把 role 改成 teacher；L40 的 `NOW()` 取第二个事务的开始时间 09:05，覆盖 `NEW.updated_at`。`created_at` 不在 SET 里，保持 09:00。
3. 方式乙在 09:00 开始一个事务，INSERT 的默认值取 09:00。09:05 的 UPSERT 仍在同一事务，`NOW()` 还是 09:00；触发器把 `NEW.updated_at` 从旧行的 09:00 改成 09:00。09:06 的 COMMIT 不会重新取时间。
4. 方式乙的 SELECT 在同一个事务内，能看到本事务刚写的 teacher 和 09:00；这是事务自己的未提交状态。其他会话在 READ COMMITTED 下要等 COMMIT 后才能看到。

| 执行方式 | INSERT 的事务开始 | UPSERT 的事务开始 | 触发器 `NOW()` | 最终 `created_at` / `updated_at` |
|---|---|---|---|---|
| 甲：两次提交 | 09:00 | 09:05 | 09:05 | 09:00 / 09:05 |
| 乙：同一事务 | 09:00 | 09:00（同一事务） | 09:00 | 09:00 / 09:00 |

补充：`NOW()` 是事务开始时间；`statement_timestamp()` 是当前语句开始时间；`clock_timestamp()` 是调用瞬间的实际时钟。想让 09:05 的 UPDATE 写入 09:05，可在触发器里改用 `clock_timestamp()`，或让 INSERT 先提交、再开第二个事务。前者会让同一事务内的多条语句时间不同，后者改变的是事务边界，二者语义不同。

**递进追问。**

**追问 1 · 如果 Alice 已经是 teacher，10:00 再执行一次同样的 UPSERT，`updated_at` 会变吗？** 会。L162 仍然命中 username 冲突，L173 仍然执行 `SET role = 'teacher'`。PostgreSQL 不会因为新旧值相同就跳过 UPDATE；行会写一个新版本，`BEFORE UPDATE` 触发器照常触发，L40 把 `updated_at` 改成 10:00。`created_at` 仍是 09:00，`RETURNING` 仍返回一行 `('alice', 'teacher')`。如果只想在角色真的变化时更新时间，可以在 DO UPDATE 后加条件：

```sql
DO UPDATE SET role = EXCLUDED.role
WHERE demo_members.role IS DISTINCT FROM EXCLUDED.role
RETURNING username, role;
```

此时角色相同，UPDATE 不执行，`RETURNING` 返回 **0 行**，`updated_at` 保持原值。这个条件会直接影响返回行数，调用方不能假设 `RETURNING` 一定有一行。

**追问 2 · 方式乙里 09:05 的 SELECT 能看到什么？** 看到 `role = teacher`、`updated_at = 09:00`，以及 `created_at = 09:00`。它看到的是本事务的未提交结果；其他会话在 COMMIT 前看不到，COMMIT 后也只看到最终值，不会看到“09:05 被写成了 09:00”的中间过程。

**追问 3 · 同一事务里改用 `clock_timestamp()` 会怎样？** `created_at` 仍取 INSERT 时的默认 `NOW()` = 09:00；`updated_at` 由触发器取 09:05 的实际时钟。两个时间不再相等。如果 `created_at` 的默认值也改成 `clock_timestamp()`，插入时会取 09:00。关键是分别决定每一列要“事务时间”还是“实际时钟”，不能只看函数名。

**常见误答。** “`NOW()` 是语句执行时的墙上时间，所以同一事务里 09:05 的 UPDATE 一定写 09:05。” 不对，`NOW()` 在 PostgreSQL 里是事务开始时间；同一事务内多次调用返回同一个值。这个误答只在两条语句分别提交、或事务在 09:05 才开始时看起来成立。

### 面试题 5 · 同一个 Alice 案例迁到 MySQL 8.4，哪些行为不能照搬？

**面试官问法。** 用第三节的 MySQL 表和第五节的 MySQL 触发器，表里已经有 Alice/student，id 为 A，profile 为上海资料。现在要执行与 L152–180 等价的“存在则把 role 改成 teacher，不存在则插入”。请写出 MySQL 8.4 的语句，并回答：

1. 执行后 Alice 的 id、profile、updated_at 分别是什么？
2. MySQL 8.4 没有 `RETURNING`，怎么读回实际写入的行？
3. 如果表上除了 `id` 主键还有 `username` 唯一键，而候选行的 id 撞到另一行、username 是新的，PostgreSQL 和 MySQL 分别会怎么做？
4. 哪些 PostgreSQL 行为不能直接照搬？

**口述答案。** MySQL 写成 `INSERT ... VALUES (...) AS incoming ON DUPLICATE KEY UPDATE role = incoming.role`。已有 Alice 时，它更新 A 这一行：id、profile、created_at 保留，role 变 teacher，`BEFORE UPDATE` 触发器把 updated_at 改成当前语句时间。MySQL 8.4 没有 `RETURNING`，要再用 `SELECT` 按 username 读回。多唯一键时，MySQL 的 `ON DUPLICATE KEY UPDATE` 会被任意唯一键触发，不能像 `ON CONFLICT (username)` 一样指定目标；候选 id 撞到 Bob、username 是新的时，MySQL 会改 Bob 那一行，PostgreSQL 则报 23505。不能照搬的还有 `RETURNING`、冲突目标、`NOW()` 的事务语义、JSONB 类型与运算符，以及同一条语句重复命中同一行的处理。

**展开推导。**

MySQL 语句：

```sql
INSERT INTO demo_members (id, username, role)
VALUES ('550e8400-e29b-41d4-a716-446655440001', 'alice', 'teacher') AS incoming
ON DUPLICATE KEY UPDATE role = incoming.role;
```

这里 B 是应用传入的候选 UUID。username 唯一键撞到 A，MySQL 更新 A 行；候选 id 不写入，所以 id 仍是 A。profile 不在 UPDATE 列表里，保持上海资料；created_at 保持原值；触发器 `SET NEW.updated_at = CURRENT_TIMESTAMP(6)` 把 updated_at 改成语句开始时间。INSERT 分支不跑 UPDATE 触发器，updated_at 取列默认值。

| 字段 | 更新前 | 候选行 incoming | 更新后 |
|---|---|---|---|
| id | A | B | A |
| username | alice | alice | alice |
| role | student | teacher | teacher |
| profile | 上海资料 | 没写 | 保留 |
| created_at | 原值 | 默认值 | 保留 |
| updated_at | 原值 | 默认值 | 触发器写入当前语句时间 |

读回：MySQL 8.4 的 INSERT 没有 `RETURNING`，执行后按 username 查：

```sql
SELECT id, username, role, profile, created_at, updated_at
FROM demo_members WHERE username = 'alice';
```

自动提交时这条 SELECT 看到已提交结果；显式事务里同一事务能看到自己刚写的行。`ROW_COUNT()` 只能告诉你分支：插入为 1，更新为 2，没有任何列真正变化时为 0（启用 `CLIENT_FOUND_ROWS` 时 0 会变成 1），但它不返回行内容。如果 `BEFORE UPDATE` 触发器又改了 `updated_at`，那也算一次列变化，实际计数要以触发器行为为准。`LAST_INSERT_ID()` 只适用于自增主键；这里的 id 是 CHAR(36)，而且 `ON DUPLICATE KEY UPDATE` 默认不会更新它。

多唯一键的例子。表里有 `id` 主键和 `username` 唯一键，现有两行：

| id | username | role |
|---|---|---|
| A | alice | student |
| X | bob | student |

候选行是 `(X, carol, teacher)`：id 撞 Bob，username carol 是新的。

- PostgreSQL 执行 `ON CONFLICT (username) DO UPDATE SET username = EXCLUDED.username, role = EXCLUDED.role`：冲突目标是 username，carol 不冲突，于是尝试插入；插入时主键 X 撞到 Bob，而主键不是本次的仲裁索引，报 `23505`，整条语句失败，两行都不变。
- MySQL 执行 `ON DUPLICATE KEY UPDATE username = incoming.username, role = incoming.role`：id X 撞到 Bob，MySQL 更新 Bob 那一行，变成 `(X, carol, teacher)`；Alice 不受影响。MySQL 无法在语句里声明“只按 username 判冲突”。

| 结果 | PostgreSQL `ON CONFLICT (username)` | MySQL `ON DUPLICATE KEY UPDATE` |
|---|---|---|
| 冲突来源 | 只处理 username 唯一索引 | 主键或任意唯一键 |
| 候选 `(X, carol, teacher)` | 主键 X 冲突，23505，不改行 | 更新 id=X 的 Bob 行 |
| 能否指定目标 | 能，`(username)` 或 `ON CONSTRAINT` | 不能 |
| 返回写入行 | `RETURNING` | 无，另查 `SELECT` |
| `NOW()` | 事务开始时间 | 语句开始时间 |

不能直接照搬的行为：

1. **`RETURNING`**：MySQL 8.4 的 INSERT/UPDATE 不支持，得在同一事务里再 SELECT，或按业务键查回。
2. **冲突目标**：`ON CONFLICT (username)` 是“只接这个唯一键”；`ON DUPLICATE KEY UPDATE` 是“任何唯一键都接”，多唯一键时可能改错行。`ON CONFLICT DO NOTHING` 也不能直接换成 `INSERT IGNORE`，后者会把多种错误降级为警告，范围更宽。
3. **`EXCLUDED`**：MySQL 8.0.19+ 用行别名 `AS incoming`；旧写法 `VALUES(col)` 已废弃。
4. **`NOW()` 语义**：PostgreSQL 是事务开始时间，MySQL 是语句开始时间。同一事务里 09:00 插入、09:05 更新，PostgreSQL 两列都可能写成 09:00，MySQL 会写成 09:00/09:05（按触发器实际执行）。
5. **JSONB 与 JSON**：MySQL 没有 JSONB 类型，也没有 GIN 索引和 `?`、`@>`、`#>` 这组运算符；路径要写 `'$.city'`，取文本用 `->>'$.city'` 或 `JSON_UNQUOTE(JSON_EXTRACT(...))`。JSON null 与 SQL NULL 的细节也要重新验证，不能把 PostgreSQL 的 `->`/`->>` 结论直接套过去。
6. **同语句重复行**：一条 PostgreSQL `INSERT ... ON CONFLICT DO UPDATE` 里若两行都要更新同一目标行，报 `21000`（`cannot affect row a second time`）；MySQL 按行顺序处理，后一行覆盖前一行。批量 UPSERT 的写法要分别验证。
7. **DDL 与触发器**：MySQL 触发器直接 `SET NEW.updated_at = ...`，不需要 `RETURN NEW`；建表、改约束的提交行为也不同。迁移时应把表结构、触发器和应用读回逻辑一起改，不能只替换 UPSERT 那一行。

**递进追问。**

**追问 1 · MySQL 里如果 Alice 已经是 teacher，再执行同一条语句，`ROW_COUNT()` 是多少？updated_at 会变吗？** 按 MySQL 文档，`ON DUPLICATE KEY UPDATE` 在没有任何列真正变化时 `ROW_COUNT()` 为 0（开启 `CLIENT_FOUND_ROWS` 时为 1），插入为 1，实际更新为 2。`updated_at` 是否变化取决于“值没变”是否仍算一次更新、以及 BEFORE UPDATE 触发器是否执行；本脚本的触发器会显式写 `CURRENT_TIMESTAMP(6)`，这一点不能从 PostgreSQL“触发器照常跑”直接类推，需在 MySQL 8.4 上实测。若业务要求“角色没变就不动时间”，更稳妥的是在 UPDATE 列表里加条件，或先 SELECT 判断，而不是依赖受影响行数。

**追问 2 · 如果候选 id 也是新的，username 撞到 Alice，MySQL 会改成 B 吗？** 不会。`ON DUPLICATE KEY UPDATE` 更新的是已有的 A 行，候选 id B 只有写在 SET 里才会被赋值；当前 SET 只有 `role`，所以 id 仍是 A。这一点和 PostgreSQL 的冲突路径相同：候选行只是提供 `incoming`/`EXCLUDED` 的值，写哪几列由 SET 决定。

**追问 3 · MySQL 8.4 怎么知道这次是插入还是更新？** `ROW_COUNT()` 给出 1 或 2，但受 `CLIENT_FOUND_ROWS` 和触发器影响，而且它不告诉你更新了哪一行。更可靠的做法是按业务键 SELECT 读回，并核对 id、role、profile 是否符合预期；如果业务需要原子地拿到写入行，就把 INSERT 和 SELECT 放在同一个事务里。

**常见误答。** “MySQL 的 `ON DUPLICATE KEY UPDATE` 就是 `ON CONFLICT (username)` 的另一种写法。” 不对：前者不能指定冲突目标，任何唯一键都能触发；多唯一键时可能更新到另一行。这个误答在只有 username 一个唯一键时看起来成立，一旦表上还有主键或其他唯一键就失效。另一个常见误答是“MySQL 8.4 也能 `RETURNING`”；MySQL 8.4 没有这个语法，MariaDB 才有类似能力。

**本节改条件清单。** 下面这些改动都只用本文件的代码和上面的初始数据，答案会随条件变化：

| 题 | 原条件 | 改动的条件 | 答案变化 |
|---|---|---|---|
| 1 | 已有 Alice | 空表 | 主键 A → B；profile 保留 → SQL NULL；触发器 1 次 → 0 次 |
| 1 | SET 只有 role | 加 `profile` | 资料保留 → 被 SQL NULL 清空；按上海筛选 1 行 → 0 行 |
| 2 | role=teacher | role=owner | 走 UPDATE → `23514`，原行不动 |
| 2 | username UNIQUE | 删 UNIQUE | 冲突更新 → `42P10`；改 `ON CONFLICT (id)` → 插入第二行 alice |
| 3 | city=上海 | 缺 city / JSON null / SQL NULL | 选中 → 不选中；`->` 与 `->>` 的中间值不同 |
| 4 | 两个事务 | 同一事务 | `updated_at` 09:05 → 09:00 |
| 4 | role 变化 | role 不变 | `updated_at` 仍变；加 `IS DISTINCT FROM` → 不变且 RETURNING 0 行 |
| 5 | 单一 username 唯一键 | 候选 id 撞 Bob | PostgreSQL `23505` 不改行；MySQL 改 Bob 行 |

## 五、验证记录

- **PostgreSQL 实测。** 在隔离的 PGlite 内存实例中加载 `uuid-ossp`，执行未改动的原始 SQL，实例报告 PostgreSQL 19.0，跑通 8 条顶层语句。另按原码分段验证已有 Alice 与空表插入、JSONB 和 text 返回类型、同事务与分事务的时间戳对比，以及角色校验 `23514` 和缺少唯一冲突目标 `42P10`。
- **文中的固定值。** A、B、T1、T2 用于手推，实际测试使用数据库生成的 UUID 和实际运行时间。MySQL 8.4 对照写法按官方手册核对，未在 MySQL 服务上执行。
