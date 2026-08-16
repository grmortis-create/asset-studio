"""Chat providers + the OpenAI translation bridge.

``/api/chat-providers``  — add, edit and delete the models that appear in the chat's
agent picker. A saved provider becomes a full Studio agent: its own sessions, its own
context meter, the same effort and permission controls Claude has.

``/api/bridge/<id>/v1/...`` — an Anthropic Messages endpoint that an OpenAI-compatible
provider is served through. Only the claude CLI calls it, and only for providers saved
with ``protocol: "openai"``.
"""
from __future__ import annotations

from typing import Any, Optional

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from .. import chat_providers, keychain, openai_bridge

router = APIRouter(prefix="/api", tags=["models"])


# ---------------------------------------------------------------------------
# provider CRUD
# ---------------------------------------------------------------------------
@router.get("/chat-providers")
def list_providers():
    return {"providers": chat_providers.list_for_ui(),
            "presets": chat_providers.PRESETS,
            "protocols": list(chat_providers.PROTOCOLS)}


class ProviderBody(BaseModel):
    id: str
    name: str = ""
    vendor: str = ""
    protocol: str = "anthropic"
    base_url: str = ""
    models: list[str] = []
    default_model: str = ""
    context_window: int = 0
    color: str = ""
    note: str = ""
    key_url: str = ""
    preset: str = ""
    api_key: Optional[str] = None      # write-only; stored in the OS keychain


def _save(body: ProviderBody, updating: str = "") -> dict:
    try:
        saved = chat_providers.save(body.model_dump(exclude={"api_key"}), updating=updating)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if body.api_key is not None:
        keychain.set_key(chat_providers.key_name(saved["id"]), body.api_key.strip())
    return {**saved, "has_key": chat_providers.has_key(saved["id"])}


@router.post("/chat-providers")
def create_provider(body: ProviderBody):
    return _save(body)


@router.put("/chat-providers/{pid}")
def update_provider(pid: str, body: ProviderBody):
    if not chat_providers.get(pid):
        raise HTTPException(404, f"no provider {pid!r}")
    old_key = keychain.get_key(chat_providers.key_name(pid))
    saved = _save(body, updating=pid)
    if saved["id"] != pid:
        # the id is the keychain name and the session-universe prefix — carry the key over
        if body.api_key is None and old_key:
            keychain.set_key(chat_providers.key_name(saved["id"]), old_key)
        keychain.delete_key(chat_providers.key_name(pid))
        saved["has_key"] = chat_providers.has_key(saved["id"])
    return saved


@router.delete("/chat-providers/{pid}")
def delete_provider(pid: str):
    if not chat_providers.delete(pid):
        raise HTTPException(404, f"no provider {pid!r}")
    return {"ok": True}


class KeyBody(BaseModel):
    value: str = ""


@router.put("/chat-providers/{pid}/key")
def set_provider_key(pid: str, body: KeyBody):
    if not chat_providers.get(pid):
        raise HTTPException(404, f"no provider {pid!r}")
    keychain.set_key(chat_providers.key_name(pid), body.value.strip())
    return {"ok": True, "has_key": chat_providers.has_key(pid)}


def _provider_or_404(pid: str) -> dict:
    p = chat_providers.get(pid)
    if not p:
        raise HTTPException(404, f"no provider {pid!r}")
    return p


@router.get("/chat-providers/{pid}/models")
async def fetch_models(pid: str):
    """Ask the provider which models it serves, for the picker. Both protocols expose
    ``GET /models``; a provider that does not is not an error — the user types an id."""
    p = _provider_or_404(pid)
    key = keychain.get_key(chat_providers.key_name(pid)) or ""
    url = str(p["base_url"]).rstrip("/") + "/models"
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(20.0)) as client:
            r = await client.get(url, headers=openai_bridge.upstream_headers(key, p))
        if r.status_code >= 400:
            return {"ok": False, "models": [], "error": f"{r.status_code} {r.text[:200]}"}
        data = r.json()
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "models": [], "error": str(e)[:200]}
    items = data.get("data") if isinstance(data, dict) else data
    ids = [str(m.get("id")) for m in (items or []) if isinstance(m, dict) and m.get("id")]
    return {"ok": True, "models": sorted(set(ids))}


@router.post("/chat-providers/{pid}/test")
async def test_provider(pid: str):
    """One cheap round-trip so the user knows the key and URL work before starting a chat."""
    p = _provider_or_404(pid)
    key = keychain.get_key(chat_providers.key_name(pid)) or ""
    model = p.get("default_model") or (p.get("models") or [""])[0]
    if not model:
        return {"ok": False, "error": "No model set for this provider. Add one first."}
    base = str(p["base_url"]).rstrip("/")
    anthropic = str(p.get("protocol")) == "anthropic"
    url = f"{base}/v1/messages" if anthropic else f"{base}/chat/completions"
    if anthropic:
        headers = {"Content-Type": "application/json", "anthropic-version": "2023-06-01",
                   "x-api-key": key, "Authorization": f"Bearer {key}"}
        payload: dict[str, Any] = {"model": model, "max_tokens": 16,
                                   "messages": [{"role": "user", "content": "Reply with OK."}]}
    else:
        headers = openai_bridge.upstream_headers(key, p)
        payload = {"model": model, "max_tokens": 16,
                   "messages": [{"role": "user", "content": "Reply with OK."}]}
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=15.0, read=60.0,
                                                           write=30.0, pool=15.0)) as client:
            r = await client.post(url, json=payload, headers=headers)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"Could not reach {url} — {str(e)[:200]}"}
    if r.status_code >= 400:
        return {"ok": False, "error": f"{r.status_code}: {r.text[:300]}"}
    try:
        data = r.json()
        if anthropic:
            reply = "".join(b.get("text", "") for b in data.get("content", []) if isinstance(b, dict))
        else:
            reply = str(((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
    except Exception:  # noqa: BLE001
        reply = ""
    return {"ok": True, "model": model, "reply": reply.strip()[:120]}


# ---------------------------------------------------------------------------
# the bridge — Anthropic in, OpenAI out
# ---------------------------------------------------------------------------
bridge = APIRouter(prefix="/api/bridge", tags=["bridge"])


def _bridge_provider(pid: str) -> dict:
    p = chat_providers.get(pid)
    if not p or str(p.get("protocol")) != "openai":
        raise HTTPException(404, f"no OpenAI-protocol provider {pid!r}")
    return p


def _resolve_model(body: dict, provider: dict) -> str:
    """The CLI sends whatever ANTHROPIC_MODEL held. If that still looks like an Anthropic
    id (an internal call the Studio did not set), fall back to the provider's default so
    the request cannot 404 upstream."""
    m = str(body.get("model") or "").split("[")[0].strip()
    if not m or m.startswith("claude-"):
        return str(provider.get("default_model") or m)
    return m


@bridge.post("/{pid}/v1/messages")
async def bridge_messages(pid: str, request: Request):
    p = _bridge_provider(pid)
    body = await request.json()
    model = _resolve_model(body, p)
    key = keychain.get_key(chat_providers.key_name(pid)) or ""
    if not key:
        # a local server needs none; a remote one will reject it and say so
        hdr = request.headers.get("x-api-key") or ""
        auth = request.headers.get("authorization") or ""
        key = "" if hdr in ("", "studio-local") else hdr
        if not key and auth.lower().startswith("bearer ") and auth[7:] != "studio-local":
            key = auth[7:]
    url = str(p["base_url"]).rstrip("/") + "/chat/completions"
    payload = openai_bridge.to_openai(body, model)
    headers = openai_bridge.upstream_headers(key, p)

    if not payload.get("stream"):
        try:
            async with httpx.AsyncClient(timeout=openai_bridge.TIMEOUT) as client:
                r = await client.post(url, json=payload, headers=headers)
        except Exception as e:  # noqa: BLE001
            return JSONResponse(status_code=502, content={
                "type": "error", "error": {"type": "api_error",
                                           "message": f"{p.get('name', pid)} unreachable: {str(e)[:300]}"}})
        if r.status_code >= 400:
            return JSONResponse(status_code=r.status_code, content={
                "type": "error", "error": {"type": "api_error",
                                           "message": f"{p.get('name', pid)}: {r.text[:600]}"}})
        return JSONResponse(content=openai_bridge.to_anthropic(r.json(), model))

    async def gen():
        try:
            async with httpx.AsyncClient(timeout=openai_bridge.TIMEOUT) as client:
                async with client.stream("POST", url, json=payload, headers=headers) as r:
                    if r.status_code >= 400:
                        detail = (await r.aread()).decode("utf-8", "replace")[:600]
                        yield openai_bridge.error_sse(f"{p.get('name', pid)}: {detail}")
                        return
                    async for chunk in openai_bridge.stream_anthropic(r, model):
                        yield chunk
        except Exception as e:  # noqa: BLE001
            yield openai_bridge.error_sse(f"{p.get('name', pid)} stream failed: {str(e)[:300]}")

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@bridge.post("/{pid}/v1/messages/count_tokens")
async def bridge_count_tokens(pid: str, request: Request):
    _bridge_provider(pid)
    return {"input_tokens": openai_bridge.count_tokens(await request.json())}
