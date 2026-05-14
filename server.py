import sys
import os
sys.path.insert(0, os.path.dirname(__file__))

import json
import logging
from typing import Dict, Any

from fastapi import FastAPI, Request, Response, HTTPException
from fastapi.responses import StreamingResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware

from config import load, save, add_provider, del_provider, update_provider, set_provider_models, set_provider_aliases, set_global_aliases, update_auth, _merge
from proxy import forward, stream_forward, fetch_models
from simulation import apply as sim_apply, status as sim_status, toggle as sim_toggle, set_prompt as sim_set_prompt
from logger import req_log

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger(__name__)

app = FastAPI(title="LLM Nexus Proxy", version="2.0.0")

app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_credentials=True, allow_methods=["*"], allow_headers=["*"])

STATIC = os.path.join(os.path.dirname(__file__), "static")


def _mask(key: str) -> str:
    if not key:
        return ""
    return key[:4] + "****" + key[-4:] if len(key) > 8 else "****"


# ===== Auth Middleware =====

SKIP_AUTH = {"/", "/admin/health"}


@app.middleware("http")
async def auth_mw(request: Request, call_next):
    path = request.url.path
    if path in SKIP_AUTH or path.startswith("/static/"):
        return await call_next(request)

    if path.startswith("/v1/"):
        cfg = load()
        a = cfg.get("auth", {})
        if not a.get("enabled"):
            return await call_next(request)
        expected = a.get("api_key", "")
        if not expected:
            return await call_next(request)
        token = request.headers.get("Authorization", "")
        if token.startswith("Bearer "):
            token = token[7:]
        if token == expected:
            return await call_next(request)
        return JSONResponse(status_code=401, content={"error": {"message": "Invalid API key", "type": "auth_error"}})

    if path.startswith("/admin/"):
        cfg = load()
        a = cfg.get("auth", {})
        ak = a.get("admin_key", "")
        if not ak:
            return await call_next(request)
        token = request.headers.get("Authorization", "")
        if token.startswith("Bearer "):
            token = token[7:]
        if not token:
            token = request.query_params.get("admin_key", "")
        if token == ak:
            return await call_next(request)
        return JSONResponse(status_code=401, content={"error": {"message": "Invalid admin key", "type": "auth_error"}})

    return await call_next(request)


# ===== Static Pages =====

app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
async def index():
    p = os.path.join(STATIC, "index.html")
    with open(p, "r", encoding="utf-8") as f:
        return Response(content=f.read(), media_type="text/html")


PAGES = ["providers", "provider-detail", "simulation", "logs", "keystats", "settings"]


@app.get("/{page}.html")
async def serve_page(page: str):
    if page not in PAGES:
        raise HTTPException(404)
    p = os.path.join(STATIC, f"{page}.html")
    with open(p, "r", encoding="utf-8") as f:
        return Response(content=f.read(), media_type="text/html")


# ===== v1 API =====

@app.post("/v1/chat/completions")
async def chat_completions(req: Request):
    body = await req.json()
    model = body.get("model", "")
    if not model:
        raise HTTPException(400, detail="model required")

    body, sim_hdr, sim_mode = sim_apply(body)
    ip = req.client.host if req.client else ""

    if body.get("stream"):
        return StreamingResponse(stream_forward(body, ip, sim_headers=sim_hdr), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Simulation-Mode": sim_mode})

    try:
        result = await forward(body, ip, sim_headers=sim_hdr)
        if sim_mode:
            result["simulation_mode"] = sim_mode
        return JSONResponse(result)
    except ValueError as e:
        return JSONResponse(status_code=400, content={"error": {"message": str(e), "type": "invalid_request_error"}})
    except Exception as e:
        return JSONResponse(status_code=502, content={"error": {"message": str(e), "type": "upstream_error"}})


@app.get("/v1/models")
async def list_models():
    cfg = load()
    grouped = {}
    all_models = []
    for pn, pc in cfg.get("providers", {}).items():
        if not pc.get("enabled"):
            continue
        ids = []
        seen = set()
        for m in pc.get("models", []):
            mid = f"{pn}/{m}"
            all_models.append({"id": mid, "object": "model", "created": 0, "owned_by": pn})
            ids.append(mid)
            seen.add(m)
        for alias, target in pc.get("model_aliases", {}).items():
            if alias not in seen:
                mid = f"{pn}/{alias}"
                all_models.append({"id": mid, "object": "model", "created": 0, "owned_by": pn, "alias_of": f"{pn}/{target}"})
                ids.append(f"{mid} → {pn}/{target}")
                seen.add(alias)
        if ids:
            grouped[pn] = ids
    all_ids = {m["id"] for m in all_models}
    proxy_ids = []
    for alias, target in cfg.get("model_aliases", {}).items():
        if alias not in all_ids:
            all_models.append({"id": alias, "object": "model", "created": 0, "owned_by": "proxy", "alias_of": target})
            proxy_ids.append(f"{alias} → {target}")
    if proxy_ids:
        grouped["proxy"] = proxy_ids
    return JSONResponse({"object": "list", "data": all_models, "grouped": grouped})


# ===== Admin: Config =====

@app.get("/admin/config")
async def get_config():
    cfg = load()
    m = json.loads(json.dumps(cfg))
    for pn, pc in m.get("providers", {}).items():
        if pc.get("api_keys"):
            pc["api_keys"] = [_mask(k) if k else "" for k in pc["api_keys"]]
        if pc.get("api_key"):
            pc["api_key"] = _mask(pc["api_key"])
    if m.get("auth", {}).get("admin_key"):
        m["auth"]["admin_key"] = _mask(m["auth"]["admin_key"])
    return JSONResponse(m)


@app.put("/admin/config")
async def update_config(req: Request):
    body = await req.json()
    cfg = load()
    save(_merge(cfg, body))
    return JSONResponse({"status": "ok"})


# ===== Admin: Auth =====

@app.get("/admin/auth")
async def get_auth():
    a = load().get("auth", {})
    return JSONResponse({"enabled": a.get("enabled", False), "api_key_preview": _mask(a.get("api_key", "")),
                         "admin_key_preview": _mask(a.get("admin_key", ""))})


@app.put("/admin/auth")
async def set_auth(req: Request):
    body = await req.json()
    update_auth(body)
    return JSONResponse({"status": "ok"})


# ===== Admin: Providers CRUD =====

@app.post("/admin/provider")
async def create_provider(req: Request):
    body = await req.json()
    name = body.get("name", "").strip()
    if not name or not body.get("base_url"):
        raise HTTPException(400, detail="name and base_url required")
    if not add_provider(name, body):
        raise HTTPException(409, detail=f"Provider '{name}' already exists")
    return JSONResponse({"status": "ok", "name": name})


@app.delete("/admin/provider/{name}")
async def remove_provider(name: str):
    if not del_provider(name):
        raise HTTPException(404, detail=f"Provider '{name}' not found")
    return JSONResponse({"status": "ok"})


@app.put("/admin/provider/{name}")
async def update_prov(name: str, req: Request):
    body = await req.json()
    if not update_provider(name, body):
        raise HTTPException(404, detail=f"Provider '{name}' not found")
    return JSONResponse({"status": "ok"})


@app.get("/admin/provider/{name}/models/remote")
async def remote_models(name: str):
    try:
        ms = await fetch_models(name)
        return JSONResponse({"provider": name, "models": ms, "count": len(ms)})
    except ValueError as e:
        raise HTTPException(404, detail=str(e))
    except Exception as e:
        raise HTTPException(502, detail=str(e))


@app.put("/admin/provider/{name}/models")
async def set_models(name: str, req: Request):
    body = await req.json()
    if not set_provider_models(name, body.get("models", [])):
        raise HTTPException(404, detail=f"Provider '{name}' not found")
    return JSONResponse({"status": "ok"})


@app.get("/admin/provider/{name}/aliases")
async def get_aliases(name: str):
    cfg = load()
    if name not in cfg.get("providers", {}):
        raise HTTPException(404)
    return JSONResponse({"aliases": cfg["providers"][name].get("model_aliases", {})})


@app.put("/admin/provider/{name}/aliases")
async def set_aliases(name: str, req: Request):
    body = await req.json()
    if not set_provider_aliases(name, body.get("aliases", {})):
        raise HTTPException(404)
    return JSONResponse({"status": "ok"})


@app.get("/admin/aliases")
async def get_global_aliases():
    return JSONResponse({"aliases": load().get("model_aliases", {})})


@app.put("/admin/aliases")
async def set_global_aliases_api(req: Request):
    body = await req.json()
    set_global_aliases(body.get("aliases", {}))
    return JSONResponse({"status": "ok"})


# ===== Admin: Simulation =====

@app.get("/admin/simulation")
async def get_sim():
    return JSONResponse(sim_status())


@app.put("/admin/simulation/{t}/toggle")
async def toggle_sim(t: str, req: Request):
    body = await req.json()
    if not sim_toggle(t, body.get("enabled", False)):
        raise HTTPException(404)
    return JSONResponse({"status": "ok", "enabled": body.get("enabled")})


@app.put("/admin/simulation/{t}/prompt")
async def set_sim_prompt(t: str, req: Request):
    body = await req.json()
    if not sim_set_prompt(t, body.get("system_prompt", "")):
        raise HTTPException(404)
    return JSONResponse({"status": "ok"})


# ===== Admin: Logs & Stats =====

@app.get("/admin/logs")
async def get_logs(limit: int = 50):
    return JSONResponse({"logs": req_log.recent(limit)})


@app.get("/admin/stats")
async def get_stats():
    return JSONResponse(req_log.stats())


@app.get("/admin/key-stats")
async def get_key_stats():
    return JSONResponse({"keys": req_log.key_stats()})


@app.get("/admin/health")
async def health():
    cfg = load()
    ps = {}
    for n, c in cfg.get("providers", {}).items():
        ps[n] = {"enabled": c.get("enabled"), "has_key": bool(c.get("api_keys", [])) or bool(c.get("api_key", "")), "key_count": len([k for k in c.get("api_keys", []) if k]) or (1 if c.get("api_key", "") else 0), "models_count": len(c.get("models", [])), "type": c.get("provider_type", "openai")}
    return JSONResponse({"status": "ok", "providers": ps, "simulation": sim_status(), "auth": {"enabled": cfg.get("auth", {}).get("enabled", False)}})


if __name__ == "__main__":
    import uvicorn
    cfg = load()
    s = cfg.get("server", {})
    uvicorn.run(app, host=s.get("host", "0.0.0.0"), port=s.get("port", 7878), log_level="info")
