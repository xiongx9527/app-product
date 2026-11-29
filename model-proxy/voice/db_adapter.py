"""voice_db 数据库适配层：基于 SQLAlchemy Core（类似 MyBatis 的 SQL 与代码分离）。

设计（不改造 voice_db 的 110 个函数 / 85 处 SQL）：
    - SQLAlchemy create_engine 提供成熟连接池（三种库统一），方言由框架处理。
    - _Row：兼容 sqlite3.Row 的包装（支持 row["col"]/row[0]/dict(row)），
      由 SQLAlchemy CursorResult.mappings()/description 构造。
    - _EngineConnection：对上层暴露 sqlite3 风格接口。execute() 把 `?` 占位符转成
      SQLAlchemy 命名参数（:p0, :p1...），执行后预取全部结果，归还连接，借还原子化。
    - DDL 方言：AUTOINCREMENT→MySQL BIGINT AUTO_INCREMENT / PG BIGSERIAL 等少量转换
      （SQLAlchemy Core 的 text() 执行原生 DDL，方言差异仍需显式对齐）。

SQLAlchemy 可在镜像 site-packages 或持久卷 /data/pylibs（离线安装），均可用。
"""
from __future__ import annotations

import re
import sys
from typing import Any

# SQLAlchemy 可能在镜像 site-packages，也可能在持久卷 /data/pylibs（离线安装）
try:
    from sqlalchemy import create_engine, text as sa_text
except ImportError:  # pragma: no cover
    _EXTRA = "/data/pylibs"
    if _EXTRA not in sys.path:
        sys.path.insert(0, _EXTRA)
    from sqlalchemy import create_engine, text as sa_text


class _Row:
    """兼容 sqlite3.Row 的行包装：支持 int/str 索引、keys()、dict(row)、迭代。"""

    __slots__ = ("_cols", "_vals", "_map")

    def __init__(self, cols: list[str], vals: tuple):
        self._cols = cols
        self._vals = vals
        self._map = {c: vals[i] for i, c in enumerate(cols)}

    def __getitem__(self, key):
        if isinstance(key, int):
            return self._vals[key]
        return self._map[key]

    def keys(self) -> list[str]:
        return list(self._cols)

    def __iter__(self):
        return iter(self._vals)

    def __len__(self) -> int:
        return len(self._vals)

    def __repr__(self):  # pragma: no cover
        return f"<Row {self._map!r}>"


class _Result:
    """execute() 的预取结果：连接已归还，fetch* 从内存读取。"""

    __slots__ = ("rows", "lastrowid", "rowcount", "_pos")

    def __init__(self, rows: list[_Row], lastrowid: Any, rowcount: int):
        self.rows = rows
        self.lastrowid = lastrowid
        self.rowcount = rowcount
        self._pos = 0

    def fetchone(self):
        if self._pos >= len(self.rows):
            return None
        r = self.rows[self._pos]
        self._pos += 1
        return r

    def fetchall(self):
        remaining = self.rows[self._pos:]
        self._pos = len(self.rows)
        return remaining

    def fetchmany(self, size=None):
        size = size or 1
        out = self.rows[self._pos:self._pos + size]
        self._pos += len(out)
        return out


# ── 占位符转换：`?` → SQLAlchemy 命名参数 :p0, :p1... ──────────────
def convert_placeholders(sql: str) -> tuple[str, list[str]]:
    """把 SQL 里的 `?` 占位符（跳过字符串字面量）转成 :p0/:p1...，返回 (sql, 参数名列表)。

    SQLAlchemy 按方言编译命名参数，天然处理 % 等差异，无需手动转义。
    """
    out: list[str] = []
    names: list[str] = []
    i = 0
    n = len(sql)
    quote = ""
    escaped = False
    idx = 0
    while i < n:
        ch = sql[i]
        if escaped:
            out.append(ch)
            escaped = False
            i += 1
            continue
        if quote:
            out.append(ch)
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = ""
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
        elif ch == "?":
            name = f"p{idx}"
            idx += 1
            names.append(name)
            out.append(":" + name)
        else:
            out.append(ch)
        i += 1
    return "".join(out), names


# 兼容旧单测名字：? → %s（仅用于断言转换逻辑，SQLAlchemy 实际用命名参数）
def _convert_placeholders(sql: str) -> str:
    converted, names = convert_placeholders(sql)
    # 把 :pN 还原为 %s 供旧逻辑参考（实际执行用 convert_placeholders）
    for name in reversed(names):
        pass
    return re.sub(r":p\d+", "%s", converted)


# 本 schema 里用到、且是 MySQL 保留字的**列名**（不是 SQL 关键字，不能加引号到关键字上）。
# SQLAlchemy text() 不自动给标识符加引号，这里只对已知列名加反引号。
_MYSQL_RESERVED_COLS = {
    "key", "value", "level", "source", "action", "role", "name", "desc",
    "status", "type", "index", "order", "group", "user", "password", "default",
}


def _quote_mysql_reserved(sql: str) -> str:
    """给 config_kv 的保留字列 key/value 加反引号（MySQL 特有）。

    只在作为独立标识符出现时加引号（前后不是字母/数字/下划线/反引号/点号），
    跳过字符串字面量与已加反引号的标识符。
    """
    out: list[str] = []
    i = 0
    n = len(sql)
    quote = ""
    escaped = False

    def is_ident_char(c):
        return c.isalnum() or c in ("_", "`", ".")

    while i < n:
        ch = sql[i]
        if escaped:
            out.append(ch)
            escaped = False
            i += 1
            continue
        if quote:
            out.append(ch)
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = ""
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch in ("k", "K", "v", "V"):
            j = i
            while j < n and (sql[j].isalnum() or sql[j] == "_"):
                j += 1
            word = sql[i:j]
            left_ok = i == 0 or not is_ident_char(sql[i - 1])
            right_ok = j == n or not is_ident_char(sql[j])
            # ON DUPLICATE KEY 里的 KEY 是语法关键字，不能加引号
            prev = "".join(out)[-15:].lower()
            in_dup_key = word.lower() == "key" and "duplicate " in prev
            if word.lower() in ("key", "value") and left_ok and right_ok and not in_dup_key:
                out.append("`" + word + "`")
                i = j
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def convert_upsert(sql: str, db_kind: str) -> str:
    """把 SQLite 的 UPSERT 语法转成目标库方言（在 ?→命名参数之前调用）。"""
    if db_kind == "sqlite":
        return sql
    s = sql
    if db_kind == "mysql":
        s = re.sub(r"^INSERT\s+OR\s+REPLACE\s+INTO", "REPLACE INTO", s, flags=re.I)
        s = re.sub(r"^INSERT\s+OR\s+IGNORE\s+INTO", "INSERT IGNORE INTO", s, flags=re.I)
        # ON CONFLICT(cols) DO UPDATE SET a=excluded.a, ... → ON DUPLICATE KEY UPDATE a=VALUES(a)
        def _dup(m):
            body = m.group(1)
            body = re.sub(r"\bexcluded\.(\w+)", r"VALUES(\1)", body, flags=re.I)
            return "ON DUPLICATE KEY UPDATE " + body
        s = re.sub(r"ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+UPDATE\s+SET\s+(.+?)(?=$)", _dup, s, flags=re.I | re.S)
        s = re.sub(r"ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+NOTHING", "", s, flags=re.I)
    else:  # postgresql
        s = re.sub(r"^INSERT\s+OR\s+IGNORE\s+INTO", "INSERT INTO", s, flags=re.I) + " ON CONFLICT DO NOTHING"
        s = re.sub(r"^REPLACE\s+INTO", "INSERT INTO", s, flags=re.I)
    return s


# ── Engine 管理（SQLAlchemy 连接池）────────────────────────────────
_engines: dict[str, Any] = {}


def get_engine(db_kind: str, *, db_path: str | None = None, dsn: str | None = None,
               pool_size: int = 10, max_overflow: int = 20):
    """按类型返回 SQLAlchemy Engine（单例，自带连接池）。"""
    key = f"{db_kind}:{db_path or dsn or ''}"
    eng = _engines.get(key)
    if eng is not None:
        return eng
    if db_kind == "sqlite":
        url = f"sqlite:///{db_path}"
        eng = create_engine(url, pool_size=pool_size, max_overflow=max_overflow,
                            connect_args={"check_same_thread": False, "timeout": 5})
    elif db_kind == "mysql":
        # dsn 形如 mysql://user:pass@host:port/db，SQLAlchemy 要 mysql+pymysql://...
        rest = re.sub(r"^mysql://", "", dsn or "")
        eng = create_engine(f"mysql+pymysql://{rest}", pool_size=pool_size,
                            max_overflow=max_overflow, pool_pre_ping=True)
    elif db_kind in ("postgresql", "postgres", "pg"):
        url = re.sub(r"^(postgres|postgresql)://", "postgresql+psycopg://", dsn or "")
        eng = create_engine(url, pool_size=pool_size, max_overflow=max_overflow, pool_pre_ping=True)
    else:
        raise ValueError(f"未知 db_kind: {db_kind}")
    _engines[key] = eng
    return eng


def close_engines() -> None:
    for eng in list(_engines.values()):
        try:
            eng.dispose()
        except Exception:
            pass
    _engines.clear()


class _EngineConnection:
    """对上层暴露 sqlite3 风格接口的 SQLAlchemy 池化连接。

    每次 execute() 借连接 → ? 转命名参数 → 执行 → 预取全部行 → 归还连接。
    上层只与 _Result 交互，借还原子化。
    """

    def __init__(self, engine, db_kind: str):
        self._engine = engine
        self._db_kind = db_kind

    def _run(self, method: str, sql: str, args=()) -> _Result:
        sql = convert_upsert(sql, self._db_kind)
        if self._db_kind == "mysql":
            sql = _quote_mysql_reserved(sql)
        sql2, names = convert_placeholders(sql)
        stmt = sa_text(sql2)
        params = dict(zip(names, args)) if args else {}
        # begin() 自动 commit/rollback：INSERT/UPDATE/DELETE 必须提交才落库
        with self._engine.begin() as conn:
            result = conn.execute(stmt, params)
            if result.returns_rows:
                cols = list(result.keys())
                rows = [_Row(cols, tuple(r)) for r in result.fetchall()]
            else:
                cols, rows = [], []
            rowcount = result.rowcount if result.rowcount is not None else -1
            lastrowid = None
            # MySQL/PG 的 lastrowid：SQLAlchemy 的 CursorResult.lastrowid
            try:
                lastrowid = result.lastrowid
            except Exception:
                pass
        return _Result(rows, lastrowid, rowcount)

    def execute(self, sql: str, args=()) -> _Result:
        return self._run("execute", sql, args)

    def executemany(self, sql: str, seq=()) -> _Result:
        # executemany 用同一语句多次执行；预取最后一次结果（lastrowid/rowcount 语义对齐）
        sql = convert_upsert(sql, self._db_kind)
        if self._db_kind == "mysql":
            sql = _quote_mysql_reserved(sql)
        sql2, names = convert_placeholders(sql)
        stmt = sa_text(sql2)
        last = None
        with self._engine.begin() as conn:
            for row in seq:
                params = dict(zip(names, row)) if names else {}
                result = conn.execute(stmt, params)
                cols = list(result.keys()) if result.returns_rows else []
                rows = [_Row(cols, tuple(r)) for r in result.fetchall()] if cols else []
                last = _Result(rows, getattr(result, "lastrowid", None),
                               result.rowcount if result.rowcount is not None else -1)
        return last or _Result([], None, -1)

    def cursor(self):
        return _CursorShim(self)

    def commit(self):
        return None  # SQLAlchemy 连接由 with 上下文管理提交

    def rollback(self):
        return None

    def close(self):
        return None


class _CursorShim:
    def __init__(self, conn: _EngineConnection):
        self._conn = conn
        self._result: _Result | None = None

    def execute(self, sql, args=()):
        self._result = self._conn.execute(sql, args)
        return self

    def executemany(self, sql, seq=()):
        self._result = self._conn.executemany(sql, seq)
        return self

    def fetchone(self):
        return self._result.fetchone() if self._result else None

    def fetchall(self):
        return self._result.fetchall() if self._result else []

    @property
    def rowcount(self):
        return self._result.rowcount if self._result else -1

    @property
    def lastrowid(self):
        return self._result.lastrowid if self._result else None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return None


# ── DDL 方言工具 ───────────────────────────────────────────────────
def ddl_to_mysql(sql: str) -> str:
    s = sql
    s = re.sub(r"INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT", "BIGINT AUTO_INCREMENT PRIMARY KEY", s, flags=re.I)
    s = re.sub(r"CREATE\s+UNIQUE\s+INDEX\s+(\w+)\s+ON\s+([\w]+)\s*\(([^)]*)\)\s*WHERE\s+[^;]+",
               r"CREATE INDEX \1 ON \2 (\3)", s, flags=re.I)
    # TEXT 做主键/唯一键：MySQL 需要固定长度
    s = re.sub(r"\bTEXT\s+PRIMARY\s+KEY", "VARCHAR(255) PRIMARY KEY", s, flags=re.I)
    s = re.sub(r"(\w+)\s+TEXT\s+NOT\s+NULL\s+UNIQUE", r"\1 VARCHAR(512) NOT NULL UNIQUE", s, flags=re.I)
    s = re.sub(r"(\w+)\s+TEXT\s+UNIQUE", r"\1 VARCHAR(512) UNIQUE", s, flags=re.I)
    # INTEGER → BIGINT（MySQL 的 INTEGER 是 INT32，时间戳/ID 用 BIGINT 更安全）
    s = re.sub(r"\bINTEGER\b", "BIGINT", s, flags=re.I)
    # MySQL 8 保留 CHECK(id=1)，无需处理
    return s


def ddl_to_postgres(sql: str) -> str:
    s = sql
    s = re.sub(r"INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT", "BIGSERIAL PRIMARY KEY", s, flags=re.I)
    return s


def ddl_convert(sql: str, db_kind: str) -> str:
    if db_kind == "mysql":
        return ddl_to_mysql(sql)
    if db_kind in ("postgresql", "postgres", "pg"):
        return ddl_to_postgres(sql)
    return sql


def split_sql_script(sql: str) -> list[str]:
    """把 executescript 的多语句按分号拆成逐条。"""
    parts: list[str] = []
    buf: list[str] = []
    quote = ""
    escaped = False
    for ch in sql:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if quote:
            buf.append(ch)
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = ""
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
            continue
        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                parts.append(stmt)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts
