"""管理面板登录会话：Redis 优先 + 进程内存降级，会话不落库。

会话（token → 账号/登录时间/到期时间）完全存 Redis/内存：
    - 配了 REDIS_URL 且连得上 → 存 Redis，多实例共享登录态；
    - Redis 没配 / 未装依赖 / 连不上 → 透明降级到进程内存（单实例可用），不阻塞登录。
会话带 TTL（= 会话有效期），到期自动消失；鉴权直接查这里，不再落 admin_sessions 表。

Redis 结构：
    voice:session:<token>   Hash {record: JSON}，TTL = expires_at - now
    voice:session:index     Set，所有在册 token，便于枚举在线用户
内存兜底：_mem[token] = record，GC 清理过期项。

对外以完整 token 为键（鉴权需要）；列表回显只暴露 token 前 8 位（sid），不泄露凭证。
"""
from __future__ import annotations

import json
import os
import threading
import time
from typing import Any

import config_store

_KEY_PREFIX = "voice:session:"
_INDEX = "voice:session:index"
_RETRY = 30  # Redis 连接失败后多久再试（秒）


def _now() -> int:
    return int(time.time())


def _sid(token: str) -> str:
    return token[:8] if token else ""


class _OnlineStore:
    def __init__(self):
        self._client = None
        self._bad_ts = 0.0
        self._lock = threading.Lock()
        self._mem: dict[str, dict[str, Any]] = {}

    # ── Redis 连接（懒加载 + 失败退避，照搬 captcha_store）──────────
    def _redis_url(self) -> str:
        try:
            v = config_store.instance().all().get("REDIS_URL")
        except Exception:
            v = None
        return str(v or os.environ.get("REDIS_URL") or "").strip()

    def _get(self):
        url = self._redis_url()
        if not url:
            return None
        if self._client is not None:
            return self._client
        if time.time() - self._bad_ts < _RETRY:
            return None
        with self._lock:
            if self._client is None and time.time() - self._bad_ts >= _RETRY:
                try:
                    import redis  # type: ignore
                    self._client = redis.from_url(
                        url, socket_connect_timeout=1, socket_timeout=1,
                        decode_responses=True,
                    )
                    self._client.ping()
                except Exception:
                    self._client = None
                    self._bad_ts = time.time()
        return self._client

    def _drop_redis(self) -> None:
        self._client = None
        self._bad_ts = time.time()

    def _gc(self) -> None:
        now = _now()
        for k in [k for k, v in self._mem.items() if v.get("expires_at", 0) < now]:
            self._mem.pop(k, None)

    # ── 对外 API ────────────────────────────────────────────────────
    def create(self, token: str, username: str, created_at: int, expires_at: int) -> None:
        if not token:
            return
        record = {"username": username, "created_at": int(created_at), "expires_at": int(expires_at)}
        c = self._get()
        if c is not None:
            try:
                ttl = max(1, int(expires_at) - _now())
                pipe = c.pipeline()
                pipe.hset(_KEY_PREFIX + token, "record", json.dumps(record))
                pipe.expire(_KEY_PREFIX + token, ttl)
                pipe.sadd(_INDEX, token)
                pipe.execute()
                return
            except Exception:
                self._drop_redis()
        with self._lock:
            self._mem[token] = record
            self._gc()

    def get(self, token: str | None) -> dict[str, Any] | None:
        """鉴权用：取会话记录（含 username/created_at/expires_at），过期或不存在返回 None。"""
        if not token:
            return None
        c = self._get()
        if c is not None:
            try:
                raw = c.hget(_KEY_PREFIX + token, "record")
                if not raw:
                    c.srem(_INDEX, token)
                    return None
                rec = json.loads(raw)
                if rec.get("expires_at", 0) < _now():
                    c.delete(_KEY_PREFIX + token)
                    c.srem(_INDEX, token)
                    return None
                return rec
            except Exception:
                self._drop_redis()
        with self._lock:
            rec = self._mem.get(token)
            if not rec:
                return None
            if rec.get("expires_at", 0) < _now():
                self._mem.pop(token, None)
                return None
            return dict(rec)

    def renew(self, token: str | None, ttl: int) -> bool:
        """滑动续期：会话有效时把到期时间刷新为 now+ttl，并重置 Redis TTL。

        返回是否成功续期（会话不存在/已过期返回 False）。created_at 保持不变，
        仅续 expires_at，保证列表里「登录时间」仍准确。
        """
        if not token:
            return False
        now = _now()
        new_exp = now + int(ttl)
        c = self._get()
        if c is not None:
            try:
                raw = c.hget(_KEY_PREFIX + token, "record")
                if not raw:
                    return False
                rec = json.loads(raw)
                if rec.get("expires_at", 0) < now:
                    c.delete(_KEY_PREFIX + token)
                    c.srem(_INDEX, token)
                    return False
                rec["expires_at"] = new_exp
                pipe = c.pipeline()
                pipe.hset(_KEY_PREFIX + token, "record", json.dumps(rec))
                pipe.expire(_KEY_PREFIX + token, max(1, int(ttl)))
                pipe.execute()
                return True
            except Exception:
                self._drop_redis()
        with self._lock:
            rec = self._mem.get(token)
            if not rec or rec.get("expires_at", 0) < now:
                return False
            rec["expires_at"] = new_exp
            return True

    def remove(self, token: str | None) -> None:
        if not token:
            return
        c = self._get()
        if c is not None:
            try:
                pipe = c.pipeline()
                pipe.delete(_KEY_PREFIX + token)
                pipe.srem(_INDEX, token)
                pipe.execute()
            except Exception:
                self._drop_redis()
        with self._lock:
            self._mem.pop(token, None)

    def remove_by_sid(self, sid: str) -> bool:
        """按 sid（token 前 8 位）强制下线。返回是否命中。"""
        if not sid or len(sid) < 8:
            return False
        hit = False
        c = self._get()
        if c is not None:
            try:
                for token in list(c.smembers(_INDEX) or []):
                    if token[:8] == sid:
                        pipe = c.pipeline()
                        pipe.delete(_KEY_PREFIX + token)
                        pipe.srem(_INDEX, token)
                        pipe.execute()
                        hit = True
            except Exception:
                self._drop_redis()
        with self._lock:
            for token in [k for k in list(self._mem) if k[:8] == sid]:
                self._mem.pop(token, None)
                hit = True
        return hit

    def remove_by_username(self, username: str) -> None:
        """账号禁用/改密/删除时，清掉该账号所有会话。"""
        c = self._get()
        if c is not None:
            try:
                for token in list(c.smembers(_INDEX) or []):
                    raw = c.hget(_KEY_PREFIX + token, "record")
                    if not raw:
                        continue
                    try:
                        rec = json.loads(raw)
                    except Exception:
                        continue
                    if rec.get("username") == username:
                        pipe = c.pipeline()
                        pipe.delete(_KEY_PREFIX + token)
                        pipe.srem(_INDEX, token)
                        pipe.execute()
            except Exception:
                self._drop_redis()
        with self._lock:
            for token in [k for k, v in self._mem.items() if v.get("username") == username]:
                self._mem.pop(token, None)

    def list_active(self) -> list[dict[str, Any]]:
        """在线用户：列出所有未过期会话，只回显 sid（token 前 8 位）。"""
        now = _now()
        c = self._get()
        if c is not None:
            try:
                out: list[dict[str, Any]] = []
                for token in list(c.smembers(_INDEX) or []):
                    raw = c.hget(_KEY_PREFIX + token, "record")
                    if not raw:
                        c.srem(_INDEX, token)
                        continue
                    try:
                        rec = json.loads(raw)
                    except Exception:
                        c.srem(_INDEX, token)
                        continue
                    if rec.get("expires_at", 0) < now:
                        c.delete(_KEY_PREFIX + token)
                        c.srem(_INDEX, token)
                        continue
                    out.append({"sid": _sid(token), "username": rec.get("username"),
                                "created_at": rec.get("created_at"), "expires_at": rec.get("expires_at")})
                out.sort(key=lambda r: r.get("created_at", 0), reverse=True)
                return out
            except Exception:
                self._drop_redis()
        with self._lock:
            self._gc()
            out = [{"sid": _sid(token), "username": v.get("username"),
                    "created_at": v.get("created_at"), "expires_at": v.get("expires_at")}
                   for token, v in self._mem.items() if v.get("expires_at", 0) >= now]
            out.sort(key=lambda r: r.get("created_at", 0), reverse=True)
            return out

    def backend(self) -> str:
        return "redis" if self._get() is not None else "memory"


_store = _OnlineStore()


# ── 函数式封装（同 captcha_store 风格）─────────────────────────────
def create(token: str, username: str, created_at: int, expires_at: int) -> None:
    _store.create(token, username, created_at, expires_at)


def get(token: str | None) -> dict[str, Any] | None:
    return _store.get(token)


def renew(token: str | None, ttl: int) -> bool:
    return _store.renew(token, ttl)


def remove(token: str | None) -> None:
    _store.remove(token)


def remove_by_sid(sid: str) -> bool:
    return _store.remove_by_sid(sid)


def remove_by_username(username: str) -> None:
    _store.remove_by_username(username)


def list_active() -> list[dict[str, Any]]:
    return _store.list_active()


def backend() -> str:
    return _store.backend()
