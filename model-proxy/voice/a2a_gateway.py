"""A2A 中转网关：对外统一入口，JSON-RPC 透传到后端 A2A agent。

设计（轻量透传 + 卡片 url 重写，不自持有 task 状态）：
    - 对外两种形态：
        1) 虚拟路径 /a2a/{name}/  —— 标准 A2A 客户端按 URL 发现，零改造对接；
        2) 统一 endpoint /a2a     —— target 从 message.metadata.target_agent 或头 X-A2A-Agent 取。
    - 对外 GET Agent Card（新旧路径兼容），POST JSON-RPC（message/send、tasks/*）。
    - 卡片 url 重写回网关，避免客户端绕过中转直连后端。
    - 后端 Agent Card 发现失败时用注册表里的 description/capabilities_json 兜底合成。
    - 鉴权由主 app 的 security_middleware 统一处理（本网关是普通路由，非 mount 子 app）。

A2A v1.0：Agent Card /.well-known/agent-card.json（旧 /.well-known/agent.json）；
JSON-RPC 2.0：message/send、message/stream、tasks/get/list/cancel。
"""
from __future__ import annotations

import json
import time
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

import voice_db

# 注册表短 TTL 缓存（管理页改完 5 秒内生效）
_CACHE_TTL = 5.0
_agents_cache: dict[str, dict[str, Any]] = {}
_agents_cache_ts = 0.0


def _load_agents() -> dict[str, dict[str, Any]]:
    global _agents_cache, _agents_cache_ts
    now = time.monotonic()
    if _agents_cache and (now - _agents_cache_ts) < _CACHE_TTL:
        return _agents_cache
    rows = voice_db.a2a_agents_list()
    _agents_cache = {r["name"]: r for r in rows if r.get("enabled")}
    _agents_cache_ts = now
    return _agents_cache


def invalidate_cache() -> None:
    global _agents_cache_ts
    _agents_cache_ts = 0.0


def _headers_of(agent: dict[str, Any]) -> dict[str, str]:
    try:
        h = json.loads(agent.get("headers_json") or "{}") or {}
    except (ValueError, TypeError):
        h = {}
    return {str(k): str(v) for k, v in h.items() if isinstance(v, (str, int, float))}


def _public_base(request: Request) -> str:
    """网关对外 base（用于重写 card.url），优先用公网转发头，回落到本地监听地址。"""
    import openai_voice_server as ovs
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or ""
    scheme = request.headers.get("x-forwarded-proto") or request.url.scheme
    if host:
        return f"{scheme}://{host}".rstrip("/")
    try:
        port = int(ovs.config_value("VOICE_PORT", "19529").strip())
    except Exception:
        port = 19529
    return f"http://127.0.0.1:{port}"


def _synthetic_card(name: str, agent: dict[str, Any]) -> dict[str, Any]:
    """注册表兜底卡片（上游不可达时用）。"""
    try:
        caps = json.loads(agent.get("capabilities_json") or "{}") or {}
    except (ValueError, TypeError):
        caps = {}
    cap_obj = caps.get("capabilities") if isinstance(caps.get("capabilities"), dict) else {}
    skills = caps.get("skills") if isinstance(caps.get("skills"), list) else []
    return {
        "name": name,
        "description": agent.get("description") or f"A2A agent {name}",
        "version": caps.get("version") or "1.0.0",
        "capabilities": cap_obj or {"streaming": False},
        "defaultInputModes": ["text"],
        "defaultOutputModes": ["text"],
        "skills": skills or [{"id": "a2a_agent", "name": name,
                              "description": agent.get("description") or "", "tags": []}],
    }


def _jsonrpc_error(rid: Any, code: int, message: str) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "error": {"code": code, "message": message}, "id": rid})


def _retry_config() -> tuple[int, float]:
    """A2A 转发重试配置：独立键（A2A_RETRY*），与 MCP 重试互不影响。"""
    import openai_voice_server as ovs
    try:
        if str(ovs.config_value("A2A_RETRY", "on")).strip().lower() == "off":
            return 0, 0.0
        times = max(0, min(5, int(ovs.config_value("A2A_RETRY_TIMES", "2") or 2)))
        backoff = max(0.0, min(5.0, float(ovs.config_value("A2A_RETRY_BACKOFF", "0.5") or 0.5)))
        return times, backoff
    except Exception:
        return 2, 0.5


def _a2a_enabled() -> bool:
    """A2A 总开关：A2A_ENABLED=off 时 /a2a 对外不可用（不影响管理页 CRUD）。"""
    import openai_voice_server as ovs
    try:
        return str(ovs.config_value("A2A_ENABLED", "on")).strip().lower() not in ("off", "0", "false", "no")
    except Exception:
        return True


def _retryable_status(status: int) -> bool:
    return status == 429 or 500 <= status < 600


async def _post_with_retry(url: str, body: dict, headers: dict, timeout) -> Any:
    """带重试地 POST 到上游 A2A：网络异常/429/5xx 重试，4xx 业务错误不重试。"""
    import asyncio
    import openai_voice_server as ovs
    retries, backoff = _retry_config()
    last_exc: Exception | None = None
    resp = None
    for attempt in range(retries + 1):
        try:
            resp = await ovs._shared_http_client().post(url, json=body, headers=headers, timeout=timeout)
            if resp.status_code < 400 or not _retryable_status(resp.status_code) or attempt >= retries:
                return resp
        except Exception as exc:
            last_exc = exc
            if attempt >= retries:
                break
        if backoff > 0:
            await asyncio.sleep(backoff * (attempt + 1))
    if resp is not None:
        return resp
    raise last_exc or RuntimeError("upstream error")


def _disabled_error() -> JSONResponse:
    return JSONResponse({"error": "A2A gateway disabled (A2A_ENABLED=off)"}, status_code=503)


def build_router() -> APIRouter:
    router = APIRouter()

    @router.get("/a2a/agents", dependencies=[])
    def list_agents(request: Request):
        # 鉴权由 security_middleware 统一处理（/a2a 不在开放白名单）
        if not _a2a_enabled():
            return {"ok": False, "disabled": True, "agents": []}
        out = []
        for name, a in _load_agents().items():
            out.append({"name": name, "description": a.get("description") or "",
                        "url": f"{_public_base(request)}/a2a/{name}/",
                        "last_ok": a.get("last_ok"), "last_seen": a.get("last_seen")})
        return {"ok": True, "agents": out}

    @router.get("/a2a/{name}/.well-known/agent-card.json")
    @router.get("/a2a/{name}/.well-known/agent.json")
    async def agent_card(name: str, request: Request):
        if not _a2a_enabled():
            return _disabled_error()
        agents = _load_agents()
        agent = agents.get(name)
        if not agent:
            return JSONResponse({"error": "agent not found"}, status_code=404)
        card = await _discover_card(name, agent)
        card["url"] = f"{_public_base(request)}/a2a/{name}/"
        return JSONResponse(card)

    @router.post("/a2a/{name}/")
    @router.post("/a2a/{name}/rpc")
    async def jsonrpc_named(name: str, request: Request):
        if not _a2a_enabled():
            return _jsonrpc_error(None, -32000, "A2A gateway disabled")
        agents = _load_agents()
        agent = agents.get(name)
        if not agent:
            return _jsonrpc_error(None, -32001, f"agent not found: {name}")
        try:
            body = await request.json()
        except Exception:
            return _jsonrpc_error(None, -32700, "parse error")
        return await _handle_rpc(name, agent, body, request)

    @router.post("/a2a")
    async def jsonrpc_unified(request: Request):
        if not _a2a_enabled():
            return _jsonrpc_error(None, -32000, "A2A gateway disabled")
        try:
            body = await request.json()
        except Exception:
            return _jsonrpc_error(None, -32700, "parse error")
        rid = body.get("id") if isinstance(body, dict) else None
        target = (request.headers.get("x-a2a-agent") or "").strip()
        if not target:
            params = body.get("params") if isinstance(body, dict) else None
            msg = (params or {}).get("message") if isinstance(params, dict) else None
            meta = (msg or {}).get("metadata") if isinstance(msg, dict) else None
            target = str((meta or {}).get("target_agent") or "").strip() if isinstance(meta, dict) else ""
        if not target:
            return _jsonrpc_error(rid, -32001, "缺少 target（X-A2A-Agent 或 message.metadata.target_agent）")
        agent = _load_agents().get(target)
        if not agent:
            return _jsonrpc_error(rid, -32001, f"agent not found: {target}")
        return await _handle_rpc(target, agent, body, request)

    return router


async def _discover_card(name: str, agent: dict[str, Any]) -> dict[str, Any]:
    import httpx
    import openai_voice_server as ovs
    base = (agent.get("base_url") or "").rstrip("/")
    hdr = _headers_of(agent)
    timeout = ovs._upstream_timeout(float(agent.get("timeout_sec") or 30))
    last_err = ""
    for path in ("/.well-known/agent-card.json", "/.well-known/agent.json"):
        try:
            r = await ovs._shared_http_client().get(base + path, headers=hdr, timeout=timeout)
            if r.status_code == 200:
                data = r.json()
                if isinstance(data, dict):
                    voice_db.a2a_agent_health(agent["id"], True)
                    return data
            last_err = f"HTTP {r.status_code}"
        except Exception as exc:
            last_err = str(exc)[:200]
    voice_db.a2a_agent_health(agent["id"], False, last_err)
    return _synthetic_card(name, agent)


async def _handle_rpc(name: str, agent: dict[str, Any], body: dict[str, Any], request: Request):
    import openai_voice_server as ovs
    if not isinstance(body, dict):
        return _jsonrpc_error(None, -32600, "invalid request")
    rid = body.get("id")
    method = body.get("method")
    if method not in ("message/send", "message/stream", "tasks/get", "tasks/cancel", "tasks/list"):
        return _jsonrpc_error(rid, -32601, "Method not found")
    base = (agent.get("base_url") or "").rstrip("/")
    hdr = _headers_of(agent)
    # 透传客户端的部分头（鉴权相关由 security_middleware 已校验，不重复透传网关凭证）
    for k in ("content-type",):
        if request.headers.get(k):
            hdr.setdefault(k, request.headers[k])
    timeout = ovs._upstream_timeout(float(agent.get("timeout_sec") or 30))

    if method == "message/stream":
        stream_mode = _stream_mode()
        if stream_mode == "reject":
            return _jsonrpc_error(rid, -32601, "message/stream 未启用")
        try:
            resp = await _post_with_retry(base, body, hdr, timeout)
        except Exception as exc:
            voice_db.a2a_agent_health(agent["id"], False, str(exc)[:200])
            return _jsonrpc_error(rid, -32000, f"upstream error: {exc}")
        ctype = resp.headers.get("content-type", "")
        is_sse = "text/event-stream" in ctype
        if is_sse and stream_mode == "passthrough":
            voice_db.a2a_agent_health(agent["id"], True)
            return StreamingResponse(
                resp.aiter_raw(), media_type="text/event-stream",
                background=None,
            )
        # 同步回退（默认）：上游返回 JSON，封装成单条 SSE
        try:
            data = resp.json()
        except Exception:
            data = {"jsonrpc": "2.0", "result": resp.text}
        voice_db.a2a_agent_health(agent["id"], resp.status_code < 400)
        def gen():
            yield "data: " + json.dumps(data, ensure_ascii=False) + "\n\n"
            yield "data: [DONE]\n\n"
        return StreamingResponse(gen(), media_type="text/event-stream")

    try:
        resp = await _post_with_retry(base, body, hdr, timeout)
    except Exception as exc:
        voice_db.a2a_agent_health(agent["id"], False, str(exc)[:200])
        return _jsonrpc_error(rid, -32000, f"upstream error: {exc}")
    voice_db.a2a_agent_health(agent["id"], resp.status_code < 400)
    try:
        data = resp.json()
    except Exception:
        data = {"jsonrpc": "2.0", "error": {"code": -32000, "message": "upstream non-JSON response"},
                "id": rid}
    return JSONResponse(data, status_code=200)


def _stream_mode() -> str:
    import openai_voice_server as ovs
    try:
        val = (ovs.config_value("A2A_STREAM_MODE", "sync_fallback") or "sync_fallback").strip().lower()
    except Exception:
        val = "sync_fallback"
    return val if val in ("passthrough", "sync_fallback", "reject") else "sync_fallback"
