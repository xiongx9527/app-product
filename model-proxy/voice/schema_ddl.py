"""voice_db 的 24 张表定义（SQLAlchemy Core MetaData）。

DDL 交给 SQLAlchemy：三种数据库（SQLite/MySQL/PostgreSQL）的保留字、类型、
自增、索引方言差异全部由框架处理，不再手工正则转换 SQL。
只建表结构；数据迁移 / 版本迁移仍由 voice_db 负责。
"""
from __future__ import annotations

from sqlalchemy import (
    MetaData, Table, Column, Integer, BigInteger, String, Text, Index,
    UniqueConstraint, ForeignKey, CheckConstraint, PrimaryKeyConstraint,
)

metadata = MetaData()

# 时间戳/ID 统一 BIGINT（秒级 epoch），文本主键/唯一键用 String 指定长度（MySQL 兼容）。
TS = BigInteger
PK = BigInteger
S64 = String(64)
S255 = String(255)
S512 = String(512)


def _ts_cols():
    return [Column("created_at", TS, nullable=False), Column("updated_at", TS, nullable=False)]


Table("schema_version", metadata,
      Column("version", Integer, primary_key=True),
      Column("applied_at", TS),
      Column("description", Text))

Table("config_kv", metadata,
      Column("key", S255, primary_key=True),
      Column("value", Text),
      Column("updated_at", TS, nullable=False),
      Column("updated_by", Text))

Table("events", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("ts", TS, nullable=False),
      Column("level", Text, nullable=False, default="info"),
      Column("source", Text),
      Column("message", Text, nullable=False),
      Column("meta", Text))
Index("idx_events_ts", metadata.tables["events"].c.ts)

Table("audit", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("ts", TS, nullable=False),
      Column("actor", Text),
      Column("action", Text, nullable=False),
      Column("detail", Text))
Index("idx_audit_ts", metadata.tables["audit"].c.ts)

Table("health_snapshots", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("ts", TS, nullable=False),
      Column("payload", Text))

Table("admin_sessions", metadata,
      Column("token", S255, primary_key=True),
      Column("username", S255, nullable=False),
      Column("created_at", TS, nullable=False),
      Column("expires_at", TS, nullable=False))

Table("admin_credentials", metadata,
      Column("id", Integer, primary_key=True, autoincrement=False),  # 固定 id=1，非自增（CHECK 约束需要）
      Column("username", S255, nullable=False),
      Column("password", S255, nullable=False),
      Column("updated_at", TS, nullable=False),
      CheckConstraint("id = 1", name="ck_admin_credentials_id"))

Table("admin_users", metadata,
      Column("username", S255, primary_key=True),
      Column("password", S255, nullable=False),
      Column("role", S64, nullable=False, default="viewer"),
      Column("enabled", Integer, nullable=False, default=1),
      Column("is_builtin", Integer, nullable=False, default=0),
      Column("updated_at", TS, nullable=False))
Index("idx_admin_users_builtin", metadata.tables["admin_users"].c.is_builtin,
      unique=True, sqlite_where=metadata.tables["admin_users"].c.is_builtin == 1)

Table("admin_grants", metadata,
      Column("username", S255, nullable=False),
      Column("feature", S255, nullable=False),
      Column("role", S64, nullable=False),
      Column("updated_at", TS, nullable=False),
      PrimaryKeyConstraint("username", "feature", name="pk_admin_grants"))

Table("role_features", metadata,
      Column("role", S64, nullable=False),
      Column("feature", S255, nullable=False),
      Column("enabled", Integer, nullable=False, default=1),
      Column("updated_at", TS, nullable=False),
      PrimaryKeyConstraint("role", "feature", name="pk_role_features"))

Table("admin_api_keys", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("key_hash", S512, nullable=False, unique=True),
      Column("key_prefix", S255, nullable=False),
      Column("name", S255, nullable=False, default=""),
      Column("enabled", Integer, nullable=False, default=1),
      Column("not_before", TS),
      Column("expires_at", TS),
      Column("allowed_ips", Text, nullable=False, default="[]"),
      Column("owner_type", S64, nullable=False, default=""),
      Column("owner_id", S255, nullable=False, default=""),
      Column("created_at", TS, nullable=False),
      Column("updated_at", TS, nullable=False))
Index("idx_api_keys_hash", metadata.tables["admin_api_keys"].c.key_hash)

Table("rate_policies", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("name", S255, nullable=False, unique=True),
      Column("description", Text),
      Column("req_per_min", Integer, nullable=False),
      Column("llm_tokens_per_min", Integer, nullable=False),
      Column("asr_seconds_per_min", Integer, nullable=False),
      Column("tts_chars_per_min", Integer, nullable=False),
      Column("embed_tokens_per_min", Integer, nullable=False, default=0),
      Column("rerank_tokens_per_min", Integer, nullable=False, default=0),
      Column("enabled", Integer, nullable=False, default=1),
      Column("is_default", Integer, nullable=False, default=0),
      Column("is_builtin", Integer, nullable=False, default=0),
      Column("period", S64, nullable=False, default="minute"),
      Column("created_at", TS, nullable=False),
      Column("updated_at", TS, nullable=False))

Table("rate_policy_bindings", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("key_id", PK, ForeignKey("admin_api_keys.id", ondelete="CASCADE"), nullable=False),
      Column("policy_id", PK, ForeignKey("rate_policies.id", ondelete="CASCADE"), nullable=False),
      UniqueConstraint("key_id", "policy_id", name="uq_rate_binding"))

Table("mcp_servers", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("name", S255, nullable=False, unique=True),
      Column("url", S512, nullable=False),
      Column("headers_json", Text, nullable=False, default="{}"),
      Column("enabled", Integer, nullable=False, default=1),
      Column("timeout_sec", Integer, nullable=False, default=30),
      Column("last_ok", Integer),
      Column("last_error", Text),
      Column("last_seen", TS),
      Column("created_at", TS, nullable=False),
      Column("updated_at", TS, nullable=False))

Table("a2a_agents", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("name", S255, nullable=False, unique=True),
      Column("base_url", S512, nullable=False),
      Column("description", Text, nullable=False, default=""),
      Column("capabilities_json", Text, nullable=False, default="{}"),
      Column("enabled", Integer, nullable=False, default=1),
      Column("headers_json", Text, nullable=False, default="{}"),
      Column("timeout_sec", Integer, nullable=False, default=30),
      Column("last_ok", Integer),
      Column("last_error", Text),
      Column("last_seen", TS),
      Column("created_at", TS, nullable=False),
      Column("updated_at", TS, nullable=False))

Table("mcp_tool_acl", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("key_id", PK, nullable=False),
      Column("qualified_name", S512, nullable=False),
      Column("created_at", TS, nullable=False),
      UniqueConstraint("key_id", "qualified_name", name="uq_mcp_acl"))

Table("mcp_http_tools", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("name", S255, nullable=False, unique=True),
      Column("description", Text, nullable=False, default=""),
      Column("url", S512, nullable=False),
      Column("method", S64, nullable=False, default="POST"),
      Column("headers_json", Text, nullable=False, default="{}"),
      Column("params_json", Text, nullable=False, default="{}"),
      Column("enabled", Integer, nullable=False, default=1),
      Column("in_mcp", Integer, nullable=False, default=0),
      Column("timeout_sec", Integer, nullable=False, default=30),
      Column("created_at", TS, nullable=False),
      Column("updated_at", TS, nullable=False))

Table("mcp_discovered_tools", metadata,
      Column("qualified_name", S512, primary_key=True),
      Column("server_id", PK, nullable=False),
      Column("source_type", S64, nullable=False, default="gateway"),
      Column("source_id", PK, nullable=False, default=0),
      Column("orig_name", S255, nullable=False),
      Column("description", Text, nullable=False, default=""),
      Column("input_schema", Text, nullable=False, default="{}"),
      Column("updated_at", TS, nullable=False))
Index("idx_mcp_discovered_server", metadata.tables["mcp_discovered_tools"].c.server_id)

Table("skills", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("name", S255, nullable=False, unique=True),
      Column("description", Text, nullable=False, default=""),
      Column("content", Text, nullable=False, default=""),
      Column("enabled", Integer, nullable=False, default=1),
      Column("created_at", TS, nullable=False),
      Column("updated_at", TS, nullable=False))

Table("voices", metadata,
      Column("id", S255, primary_key=True),
      Column("provider", S64, nullable=False, default="builtin"),
      Column("model", S255, nullable=False, default=""),
      Column("desc_zh", Text),
      Column("desc_en", Text),
      Column("sort", Integer, nullable=False, default=0),
      Column("is_default", Integer, nullable=False, default=0))
Index("idx_voices_pm", metadata.tables["voices"].c.provider, metadata.tables["voices"].c.model)

Table("speech_models", metadata,
      Column("kind", S64, nullable=False),
      Column("provider", S64, nullable=False),
      Column("protocol", S64, nullable=False, default=""),
      Column("model", S255, nullable=False),
      Column("is_default", Integer, nullable=False, default=0),
      Column("sort", Integer, nullable=False, default=0),
      PrimaryKeyConstraint("kind", "provider", "model", name="pk_speech_models"))
Index("idx_speech_models_kp", metadata.tables["speech_models"].c.kind, metadata.tables["speech_models"].c.provider)

Table("enabled_speech_models", metadata,
      Column("kind", S64, nullable=False),
      Column("provider", S64, nullable=False),
      Column("model", S255, nullable=False),
      Column("is_default", Integer, nullable=False, default=0),
      Column("sort", Integer, nullable=False, default=0),
      PrimaryKeyConstraint("kind", "provider", "model", name="pk_enabled_models"))
Index("idx_enabled_models_kp", metadata.tables["enabled_speech_models"].c.kind,
      metadata.tables["enabled_speech_models"].c.provider)

Table("asr_corrections", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("correct", S255, nullable=False, unique=True),
      Column("pinyin", S512, nullable=False, default=""),
      Column("note", Text),
      Column("updated_at", TS, nullable=False))

Table("asr_correction_variants", metadata,
      Column("id", PK, primary_key=True, autoincrement=True),
      Column("correction_id", PK, ForeignKey("asr_corrections.id", ondelete="CASCADE"), nullable=False),
      Column("wrong", S255, nullable=False),
      Column("pinyin", S512, nullable=False, default=""),
      Column("note", Text),
      Column("updated_at", TS, nullable=False),
      UniqueConstraint("correction_id", "wrong", name="uq_asr_variant"))
Index("idx_asr_variants_cid", metadata.tables["asr_correction_variants"].c.correction_id)
Index("idx_asr_variants_pinyin", metadata.tables["asr_correction_variants"].c.pinyin)
