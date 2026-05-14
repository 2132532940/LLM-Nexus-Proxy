import httpx
import json
import time
import logging
from typing import Dict, Any, Optional, AsyncIterator, List

from config import load, resolve_model, get_api_key
from logger import req_log, RequestLog

logger = logging.getLogger(__name__)

TYPE_HEADERS = {
    "openai": lambda k: {"Authorization": f"Bearer {k}", "Content-Type": "application/json"},
    "anthropic": lambda k: {"x-api-key": k, "Content-Type": "application/json", "anthropic-version": "2023-06-01"},
    "anthropic-bearer": lambda k: {"Authorization": f"Bearer {k}", "Content-Type": "application/json", "anthropic-version": "2023-06-01"},
    "google": lambda k: {"Content-Type": "application/json"},
}


def _get_auth_type(pc: Dict) -> str:
    at = pc.get("auth_type", "")
    if at in TYPE_HEADERS:
        return at
    ptype = pc.get("provider_type", "openai")
    if ptype == "anthropic":
        base = pc.get("base_url", "")
        if "anthropic.com" in base:
            return "anthropic"
        return "anthropic-bearer"
    return ptype


def _strip_provider(model: str, cfg: Dict) -> tuple:
    if "/" in model:
        pn, m = model.split("/", 1)
        if pn in cfg.get("providers", {}):
            return m, pn
    return model, None


def _detect_provider(model: str, cfg: Dict) -> Optional[str]:
    bare, forced = _strip_provider(model, cfg)
    if forced:
        return forced
    for pn, pc in cfg.get("providers", {}).items():
        if model in pc.get("model_aliases", {}):
            return pn
    for pn, pc in cfg.get("providers", {}).items():
        if not pc.get("enabled"):
            continue
        if model in pc.get("models", []):
            return pn
    for pn, pc in cfg.get("providers", {}).items():
        if not pc.get("enabled"):
            continue
        if any(model.startswith(m.split("-")[0]) for m in pc.get("models", [])):
            return pn
    return cfg.get("default_provider", "openai")


def _build_url(base_url: str, model: str, ptype: str, api_key: str) -> str:
    base = base_url.rstrip("/")
    if ptype == "anthropic":
        return f"{base}/v1/messages"
    if ptype == "google":
        return f"{base}/v1beta/models/{model}:generateContent?key={api_key}"
    return f"{base}/v1/chat/completions"


def _to_anthropic(body: Dict) -> Dict:
    msgs = body.get("messages", [])
    sys_text = None
    conv = []
    for m in msgs:
        if m["role"] == "system":
            sys_text = m["content"]
        else:
            conv.append({"role": m["role"], "content": m["content"]})
    r = {"model": body.get("model", ""), "messages": conv, "max_tokens": body.get("max_tokens", 4096)}
    if sys_text:
        r["system"] = sys_text
    for k in ("temperature", "top_p"):
        if body.get(k) is not None:
            r[k] = body[k]
    if body.get("stream"):
        r["stream"] = True
    return r


def _to_google(body: Dict) -> Dict:
    msgs = body.get("messages", [])
    sys_inst = None
    contents = []
    for m in msgs:
        if m["role"] == "system":
            sys_inst = {"parts": [{"text": m["content"]}]}
        elif m["role"] == "user":
            contents.append({"role": "user", "parts": [{"text": m["content"]}]})
        elif m["role"] == "assistant":
            contents.append({"role": "model", "parts": [{"text": m["content"]}]})
    r = {"contents": contents}
    if sys_inst:
        r["systemInstruction"] = sys_inst
    gc = {}
    if body.get("temperature") is not None:
        gc["temperature"] = body["temperature"]
    if body.get("top_p") is not None:
        gc["topP"] = body["top_p"]
    if body.get("max_tokens") is not None:
        gc["maxOutputTokens"] = body["max_tokens"]
    if gc:
        r["generationConfig"] = gc
    return r


def _from_anthropic(resp: Dict, model: str) -> Dict:
    text = "".join(b.get("text", "") for b in resp.get("content", []) if b.get("type") == "text")
    u = resp.get("usage", {})
    return {
        "id": f"chatcmpl-{resp.get('id', 'x')}", "object": "chat.completion", "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": u.get("input_tokens", 0), "completion_tokens": u.get("output_tokens", 0),
                  "total_tokens": u.get("input_tokens", 0) + u.get("output_tokens", 0)}
    }


def _from_google(resp: Dict, model: str) -> Dict:
    cands = resp.get("candidates", [])
    text = ""
    if cands:
        for p in cands[0].get("content", {}).get("parts", []):
            text += p.get("text", "")
    u = resp.get("usageMetadata", {})
    return {
        "id": f"chatcmpl-g-{int(time.time())}", "object": "chat.completion", "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": u.get("promptTokenCount", 0), "completion_tokens": u.get("candidatesTokenCount", 0),
                  "total_tokens": u.get("totalTokenCount", 0)}
    }


def _anthropic_stream_chunk(data_str: str, model: str) -> Optional[Dict]:
    try:
        d = json.loads(data_str)
    except json.JSONDecodeError:
        return None
    t = d.get("type", "")
    if t == "content_block_delta":
        return {"id": f"chatcmpl-{d.get('id', 's')}", "object": "chat.completion.chunk", "created": int(time.time()),
                "model": model, "choices": [{"index": 0, "delta": {"content": d.get("delta", {}).get("text", "")}, "finish_reason": None}]}
    if t == "message_delta":
        stop = d.get("delta", {}).get("stop_reason")
        if stop:
            return {"id": f"chatcmpl-{d.get('id', 's')}", "object": "chat.completion.chunk", "created": int(time.time()),
                    "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
    if t == "message_stop":
        return None
    return None


def _make_log(model, provider, stream, ip):
    return RequestLog(provider=provider, model=model, stream=stream, client_ip=ip)


def _finish_log(log, start, result=None, err=None):
    log.latency_ms = (time.time() - start) * 1000
    if err:
        log.status = "error"
        log.error = str(err)[:200]
    else:
        log.status = "success"
        if result:
            u = result.get("usage", {})
            log.prompt_tokens = u.get("prompt_tokens", 0)
            log.completion_tokens = u.get("completion_tokens", 0)
            log.total_tokens = u.get("total_tokens", 0)
    req_log.add(log)


async def forward(body: Dict, ip: str = "", sim_headers: Dict = None) -> Dict:
    cfg = load()
    model = body.get("model", "")
    provider = _detect_provider(model, cfg)
    if not provider or provider not in cfg.get("providers", {}):
        raise ValueError(f"找不到模型 '{model}' 对应的可用供应商")

    pc = cfg["providers"][provider]
    if not pc.get("enabled"):
        raise ValueError(f"供应商 '{provider}' 未启用")

    ptype = pc.get("provider_type", "openai")
    api_key = get_api_key(provider)
    if not api_key and ptype != "google":
        raise ValueError(f"供应商 '{provider}' 未配置 API Key")

    actual = resolve_model(model, provider, cfg)
    rb = json.loads(json.dumps(body))
    rb["model"] = actual

    log = _make_log(model, provider, body.get("stream", False), ip)
    log.api_key_used = api_key[:8] + "..." if len(api_key) > 8 else api_key
    t0 = time.time()

    try:
        url = _build_url(pc["base_url"], actual, ptype, api_key)
        auth_type = _get_auth_type(pc)
        headers = TYPE_HEADERS.get(auth_type, lambda k: {"Authorization": f"Bearer {k}", "Content-Type": "application/json"})(api_key)
        if sim_headers:
            headers.update(sim_headers)

        if ptype == "anthropic":
            req_body = _to_anthropic(rb)
        elif ptype == "google":
            req_body = _to_google(rb)
        else:
            req_body = rb

        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=10.0, read=300.0, write=10.0, pool=10.0)) as c:
            resp = await c.post(url, headers=headers, json=req_body)
            resp.raise_for_status()
            raw = resp.json()

        if ptype == "anthropic":
            result = _from_anthropic(raw, model)
        elif ptype == "google":
            result = _from_google(raw, model)
        else:
            result = raw
            result["model"] = model
            if not result.get("choices"):
                logger.warning(f"Empty choices from {provider}/{actual}: {json.dumps(raw)[:200]}")

        _finish_log(log, t0, result)
        return result
    except httpx.TimeoutException as e:
        _finish_log(log, t0, err=e)
        raise ValueError(f"请求 {provider}/{actual} 超时")
    except httpx.HTTPStatusError as e:
        _finish_log(log, t0, err=e)
        detail = str(e)
        try:
            err_body = e.response.json()
            detail = json.dumps(err_body, ensure_ascii=False)[:300]
        except Exception:
            pass
        raise ValueError(f"上游 {provider} 返回 {e.response.status_code}: {detail}")
    except Exception as e:
        _finish_log(log, t0, err=e)
        raise


async def stream_forward(body: Dict, ip: str = "", sim_headers: Dict = None) -> AsyncIterator[bytes]:
    cfg = load()
    model = body.get("model", "")
    provider = _detect_provider(model, cfg)
    if not provider or provider not in cfg.get("providers", {}):
        raise ValueError(f"找不到模型 '{model}' 对应的可用供应商")

    pc = cfg["providers"][provider]
    if not pc.get("enabled"):
        raise ValueError(f"供应商 '{provider}' 未启用")

    ptype = pc.get("provider_type", "openai")
    api_key = get_api_key(provider)
    if not api_key and ptype != "google":
        raise ValueError(f"供应商 '{provider}' 未配置 API Key")

    actual = resolve_model(model, provider, cfg)
    rb = json.loads(json.dumps(body))
    rb["model"] = actual

    log = _make_log(model, provider, True, ip)
    log.api_key_used = api_key[:8] + "..." if len(api_key) > 8 else api_key
    t0 = time.time()

    try:
        url = _build_url(pc["base_url"], actual, ptype, api_key)
        auth_type = _get_auth_type(pc)
        headers = TYPE_HEADERS.get(auth_type, lambda k: {"Authorization": f"Bearer {k}", "Content-Type": "application/json"})(api_key)
        if sim_headers:
            headers.update(sim_headers)

        if ptype == "anthropic":
            req_body = _to_anthropic(rb)
            req_body["stream"] = True
        elif ptype == "google":
            req_body = _to_google(rb)
        else:
            req_body = rb.copy()
            req_body["stream"] = True

        timeout = httpx.Timeout(connect=10.0, read=300.0, write=10.0, pool=10.0)
        async with httpx.AsyncClient(timeout=timeout) as c:
            async with c.stream("POST", url, headers=headers, json=req_body) as resp:
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    if not line.strip():
                        continue
                    if ptype == "anthropic":
                        if line.startswith("event:"):
                            continue
                        if line.startswith("data: "):
                            payload = line[6:].strip()
                            if payload == "[DONE]":
                                yield b"data: [DONE]\n\n"
                                return
                            chunk = _anthropic_stream_chunk(payload, model)
                            if chunk:
                                yield f"data: {json.dumps(chunk)}\n\n".encode()
                    else:
                        if line.startswith("data: "):
                            payload = line[6:].strip()
                            if payload == "[DONE]":
                                yield b"data: [DONE]\n\n"
                                return
                            try:
                                chunk = json.loads(payload)
                                if "model" in chunk:
                                    chunk["model"] = model
                                yield f"data: {json.dumps(chunk)}\n\n".encode()
                            except json.JSONDecodeError:
                                yield f"{line}\n\n".encode()
                        elif line.startswith(":"):
                            continue

        _finish_log(log, t0)
    except httpx.TimeoutException as e:
        _finish_log(log, t0, err=e)
        err_chunk = {"id": "chatcmpl-error", "object": "chat.completion.chunk", "created": int(time.time()),
                     "model": model, "choices": [{"index": 0, "delta": {"role": "assistant", "content": f"[Error] Stream timeout: {provider}/{actual}"}, "finish_reason": None}]}
        yield f"data: {json.dumps(err_chunk)}\n\n".encode()
        done_chunk = {"id": "chatcmpl-error", "object": "chat.completion.chunk", "created": int(time.time()),
                      "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
        yield f"data: {json.dumps(done_chunk)}\n\n".encode()
        yield b"data: [DONE]\n\n"
    except httpx.HTTPStatusError as e:
        _finish_log(log, t0, err=e)
        err_msg = f"[Error] Upstream {provider} returned {e.response.status_code}"
        err_chunk = {"id": "chatcmpl-error", "object": "chat.completion.chunk", "created": int(time.time()),
                     "model": model, "choices": [{"index": 0, "delta": {"role": "assistant", "content": err_msg}, "finish_reason": None}]}
        yield f"data: {json.dumps(err_chunk)}\n\n".encode()
        done_chunk = {"id": "chatcmpl-error", "object": "chat.completion.chunk", "created": int(time.time()),
                      "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
        yield f"data: {json.dumps(done_chunk)}\n\n".encode()
        yield b"data: [DONE]\n\n"
    except Exception as e:
        _finish_log(log, t0, err=e)
        err_chunk = {"id": "chatcmpl-error", "object": "chat.completion.chunk", "created": int(time.time()),
                     "model": model, "choices": [{"index": 0, "delta": {"role": "assistant", "content": f"[Error] {str(e)[:200]}"}, "finish_reason": None}]}
        yield f"data: {json.dumps(err_chunk)}\n\n".encode()
        done_chunk = {"id": "chatcmpl-error", "object": "chat.completion.chunk", "created": int(time.time()),
                      "model": model, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
        yield f"data: {json.dumps(done_chunk)}\n\n".encode()
        yield b"data: [DONE]\n\n"


async def fetch_models(provider_name: str) -> List[Dict]:
    cfg = load()
    if provider_name not in cfg.get("providers", {}):
        raise ValueError(f"供应商 '{provider_name}' 不存在")
    pc = cfg["providers"][provider_name]
    base = pc["base_url"].rstrip("/")
    key = get_api_key(provider_name)
    ptype = pc.get("provider_type", "openai")

    auth_type = _get_auth_type(pc)
    if ptype == "anthropic":
        if auth_type == "anthropic-bearer":
            url, hdrs = f"{base}/v1/models", {"Authorization": f"Bearer {key}", "anthropic-version": "2023-06-01"}
        else:
            url, hdrs = f"{base}/v1/models", {"x-api-key": key, "anthropic-version": "2023-06-01"}
    elif ptype == "google":
        url, hdrs = f"{base}/v1beta/models?key={key}", {}
    else:
        url, hdrs = f"{base}/v1/models", {"Authorization": f"Bearer {key}"}

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=5.0, read=15.0)) as c:
            resp = await c.get(url, headers=hdrs)
            resp.raise_for_status()
            data = resp.json()
        if ptype == "google":
            return [{"id": m.get("name", "").replace("models/", ""), "owned_by": provider_name}
                    for m in data.get("models", []) if "embedding" not in m.get("name", "").lower()]
        return data.get("data", [])
    except Exception as e:
        logger.warning(f"Fetch models failed for {provider_name}: {e}")
        return []
