"""管理面板路由 · A2A 中转网关域：后端 agent 注册表 CRUD + 连通测试。

由 admin_panel.register_admin_routes 在运行时加载。
"""
from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException

import admin_panel as ap
import voice_db


def _invalidate_gateway_cache() -> None:
    """agent 变更后让网关注册表缓存立即失效（延迟 import 避免循环依赖）。"""
    try:
        import a2a_gateway
        a2a_gateway.invalidate_cache()
    except Exception:
        pass


def _mask_headers(raw: str) -> str:
    """脱敏 headers_json：值用 •••• 代替，避免明文回传（编辑时哨兵保留原值）。"""
    try:
        d = json.loads(raw) if raw else {}
    except (ValueError, TypeError):
        d = {}
    return json.dumps({k: ("••••••" if v else "") for k, v in (d or {}).items()},
                      ensure_ascii=False)


_SENTINEL = "••••••"


def _merge_headers(old: str, new: str) -> str:
    """编辑时若字段值是脱敏哨兵，保留旧值，避免把真实密钥覆盖成星号。"""
    try:
        o = json.loads(old) if old else {}
        n = json.loads(new) if new else {}
    except (ValueError, TypeError):
        return new or "{}"
    if not isinstance(o, dict):
        o = {}
    if not isinstance(n, dict):
        n = {}
    for k, v in list(n.items()):
        if isinstance(v, str) and v.strip() == _SENTINEL and k in o:
            n[k] = o[k]
    return json.dumps(n, ensure_ascii=False)


async def _probe_card(base: str, headers_raw: str, timeout: int) -> tuple[bool, dict, str]:
    """探测后端 Agent Card（新旧路径），返回 (ok, card/错误详情, 错误信息)。"""
    import httpx
    base = (base or "").strip().rstrip("/")
    try:
        hdr = json.loads(headers_raw or "{}") or {}
    except (ValueError, TypeError):
        hdr = {}
    last_err = ""
    url_used = ""
    async with httpx.AsyncClient(timeout=max(1, int(timeout or 30)), follow_redirects=True) as c:
        for path in ("/.well-known/agent-card.json", "/.well-known/agent.json"):
            url = base + path
            try:
                r = await c.get(url, headers=hdr)
                url_used = url
                if r.status_code == 200:
                    data = r.json()
                    card = {k: data.get(k) for k in ("name", "description", "version", "skills", "capabilities")} \
                        if isinstance(data, dict) else {}
                    return True, {"ok": True, "path": path, "card": card}, ""
                last_err = f"HTTP {r.status_code}"
            except Exception as exc:
                last_err = str(exc)[:200]
    return False, {"ok": False, "error": last_err, "url": url_used}, last_err


def build_router() -> APIRouter:
    router = APIRouter()
    require_admin = ap.require_admin

    @router.get("/admin/api/a2a/agents", dependencies=[Depends(require_admin)])
    def a2a_agents_list():
        rows = voice_db.a2a_agents_list()
        for r in rows:
            r["headers_json"] = _mask_headers(r.get("headers_json") or "{}")
        return {"agents": rows}

    @router.post("/admin/api/a2a/agents", dependencies=[Depends(require_admin)])
    def a2a_agent_add(body: dict[str, Any]):
        name = str(body.get("name") or "").strip()
        base_url = str(body.get("base_url") or "").strip().rstrip("/")
        if not name or not base_url:
            raise HTTPException(400, "name 和 base_url 必填")
        if not base_url.lower().startswith(("http://", "https://")):
            raise HTTPException(400, "base_url 必须是 http(s) 地址")
        if not name.replace("-", "").replace("_", "").isalnum():
            raise HTTPException(400, "name 只能含字母、数字、-、_（作路径段）")
        try:
            json.loads(body.get("headers_json") or "{}")
        except (ValueError, TypeError):
            raise HTTPException(400, "headers_json 不是合法 JSON")
        try:
            voice_db.a2a_agent_add(
                name, base_url,
                str(body.get("description") or ""),
                body.get("capabilities_json") or "{}",
                body.get("headers_json") or "{}",
                int(body.get("enabled", 1)), int(body.get("timeout_sec") or 30),
            )
        except Exception as exc:
            raise HTTPException(400, f"新增失败（name 重复？）: {exc}")
        _invalidate_gateway_cache()
        return {"ok": True}

    @router.patch("/admin/api/a2a/agents/{sid}", dependencies=[Depends(require_admin)])
    def a2a_agent_update(sid: int, body: dict[str, Any]):
        old = voice_db.a2a_agent_get(sid)
        if not old:
            raise HTTPException(404, "agent 不存在")
        fields = {k: body[k] for k in ("name", "base_url", "description",
                                       "capabilities_json", "headers_json", "enabled", "timeout_sec")
                  if k in body}
        if "base_url" in fields:
            fields["base_url"] = str(fields["base_url"] or "").strip().rstrip("/")
            if not fields["base_url"].lower().startswith(("http://", "https://")):
                raise HTTPException(400, "base_url 必须是 http(s) 地址")
        if "headers_json" in fields:
            fields["headers_json"] = _merge_headers(old.get("headers_json") or "{}", fields["headers_json"] or "{}")
            try:
                json.loads(fields["headers_json"])
            except (ValueError, TypeError):
                raise HTTPException(400, "headers_json 不是合法 JSON")
        voice_db.a2a_agent_update(sid, fields)
        _invalidate_gateway_cache()
        return {"ok": True}

    @router.delete("/admin/api/a2a/agents/{sid}", dependencies=[Depends(require_admin)])
    def a2a_agent_delete(sid: int):
        voice_db.a2a_agent_delete(sid)
        _invalidate_gateway_cache()
        return {"ok": True}

    @router.post("/admin/api/a2a/agents/{sid}/test", dependencies=[Depends(require_admin)])
    async def a2a_agent_test(sid: int):
        """测试已保存 agent 的连通性（探测 Agent Card），并回写健康状态。"""
        agent = voice_db.a2a_agent_get(sid)
        if not agent:
            raise HTTPException(404, "agent 不存在")
        ok, result, err = await _probe_card(
            agent.get("base_url") or "", agent.get("headers_json") or "{}",
            int(agent.get("timeout_sec") or 30))
        voice_db.a2a_agent_health(sid, ok, err)
        return result

    @router.post("/admin/api/a2a/test-one", dependencies=[Depends(require_admin)])
    async def a2a_agent_test_one(body: dict[str, Any]):
        """表单内测试：用填写中的 base_url/headers 直接探测，不落库、不影响健康记录。"""
        base = str((body or {}).get("base_url") or "").strip()
        if not base.lower().startswith(("http://", "https://")):
            raise HTTPException(400, "base_url 必须是 http(s) 地址")
        _ok, result, _err = await _probe_card(
            base, str((body or {}).get("headers_json") or "{}"),
            int((body or {}).get("timeout_sec") or 30))
        return result

    return router
