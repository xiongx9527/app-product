"""一次性迁移：SQLite voice.db → MySQL（VOICE_DB=mysql 时启动时自动调用）。

- 先备份 SQLite（由调用方/脚本保证），本脚本只读 SQLite、写 MySQL。
- 24 张表按依赖顺序清空目标后导入；日志表只迁最近 5000 行。
- 迁移标记写入 MySQL config_kv（MIGRATED_FROM_SQLITE），避免重复。
"""
from __future__ import annotations

import os
import sqlite3
import sys
from typing import Any

# MySQL 用 SQLAlchemy 引擎写
try:
    import db_adapter
    from sqlalchemy import text as sa_text
except ImportError:
    sys.path.insert(0, "/data/pylibs")
    import db_adapter
    from sqlalchemy import text as sa_text

# 迁移顺序（外键依赖：先主表后从表；config_kv 先迁，便于写迁移标记）
ORDER = [
    "config_kv", "schema_version", "admin_users", "admin_credentials",
    "admin_api_keys", "admin_grants", "role_features", "rate_policies",
    "rate_policy_bindings", "mcp_servers", "a2a_agents", "mcp_tool_acl",
    "mcp_http_tools", "mcp_discovered_tools", "skills", "voices",
    "speech_models", "enabled_speech_models", "asr_corrections",
    "asr_correction_variants", "events", "audit", "health_snapshots",
    "admin_sessions",  # 已废弃（会话走 Redis），空表也迁（通常 0 或旧数据）
]
# 日志表上限
LOG_TABLES = {"events": 5000, "audit": 5000, "health_snapshots": 5000}
MIGRATION_KEY = "MIGRATED_FROM_SQLITE"


def _sqlite_tables(src: str) -> list[str]:
    c = sqlite3.connect(src)
    rows = c.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    c.close()
    return [r[0] for r in rows]


def migrate(sqlite_path: str, mysql_dsn: str) -> dict[str, Any]:
    if not os.path.exists(sqlite_path):
        return {"ok": False, "error": f"SQLite 源库不存在: {sqlite_path}"}
    src = sqlite3.connect(sqlite_path)
    src.row_factory = sqlite3.Row

    engine = db_adapter.get_engine("mysql", dsn=mysql_dsn)
    stats: dict[str, int] = {}

    # 已迁移过则跳过（除非强制）
    with engine.connect() as conn:
        row = conn.execute(sa_text("SELECT value FROM config_kv WHERE `key`=:k"), {"k": MIGRATION_KEY}).fetchone()
        if row:
            src.close()
            return {"ok": True, "skipped": True, "reason": "already migrated", "stats": stats}

    try:
        for table in ORDER:
            if table not in _sqlite_tables(sqlite_path):
                stats[table] = 0
                continue
            q = f"SELECT * FROM {table}"
            if table in LOG_TABLES:
                q += f" ORDER BY id DESC LIMIT {LOG_TABLES[table]}"
            rows = src.execute(q).fetchall()
            if not rows:
                stats[table] = 0
                continue
            cols = list(rows[0].keys())
            col_sql = ", ".join(f"`{c}`" for c in cols)
            ph = ", ".join(f":v{i}" for i in range(len(cols)))
            # 先清空目标表
            with engine.begin() as conn:
                conn.execute(sa_text(f"DELETE FROM `{table}`"))
            # 分批插入
            batch = 100
            with engine.begin() as conn:
                for i in range(0, len(rows), batch):
                    chunk = rows[i:i + batch]
                    params = [{f"v{j}": r[c] for j, c in enumerate(cols)} for r in chunk]
                    conn.execute(sa_text(f"INSERT INTO `{table}` ({col_sql}) VALUES ({ph})"), params)
            stats[table] = len(rows)

        # 迁移标记
        import time
        with engine.begin() as conn:
            conn.execute(sa_text(
                "INSERT INTO config_kv (`key`,value,updated_at) VALUES(:k,:v,:t) "
                "ON DUPLICATE KEY UPDATE value=:v, updated_at=:t"),
                {"k": MIGRATION_KEY, "v": "1", "t": int(time.time())})
        return {"ok": True, "stats": stats}
    except Exception as exc:
        return {"ok": False, "error": str(exc)[:500], "stats": stats}
    finally:
        src.close()


if __name__ == "__main__":
    sqlite_path = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("VOICE_DB_PATH", "/data/voice.db")
    dsn = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("VOICE_MYSQL_DSN", "")
    print(migrate(sqlite_path, dsn))
