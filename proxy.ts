import { load, resolve_model, get_api_key } from "./config.ts";
import { req_log } from "./logger.ts";
import type { RequestLog } from "./logger.ts";

const TYPE_HEADERS: Record<string, (k: string) => Record<string, string>> = {
  openai: (k) => ({ Authorization: `Bearer ${k}`, "Content-Type": "application/json" }),
  anthropic: (k) => ({ "x-api-key": k, "Content-Type": "application/json", "anthropic-version": "2023-06-01" }),
  "anthropic-bearer": (k) => ({ Authorization: `Bearer ${k}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01" }),
  google: (_k) => ({ "Content-Type": "application/json" }),
};

function _get_auth_type(pc: Record<string, any>): string {
  const at = pc.auth_type ?? "";
  if (at in TYPE_HEADERS) return at;
  const ptype = pc.provider_type ?? "openai";
  if (ptype === "anthropic") {
    const base = pc.base_url ?? "";
    if (base.includes("anthropic.com")) return "anthropic";
    return "anthropic-bearer";
  }
  return ptype;
}

function _strip_provider(model: string, cfg: Record<string, any>): [string, string | null] {
  if (model.includes("/")) {
    const idx = model.indexOf("/");
    const pn = model.slice(0, idx);
    const m = model.slice(idx + 1);
    if (pn in (cfg.providers ?? {})) return [m, pn];
  }
  return [model, null];
}

function _detect_provider(model: string, cfg: Record<string, any>): string | null {
  const [_, forced] = _strip_provider(model, cfg);
  if (forced) return forced;
  const providers = cfg.providers ?? {};
  for (const [pn, pc] of Object.entries(providers)) {
    if (model in (pc.model_aliases ?? {})) return pn;
  }
  for (const [pn, pc] of Object.entries(providers)) {
    if (!pc.enabled) continue;
    if ((pc.models as string[]).includes(model)) return pn;
  }
  for (const [pn, pc] of Object.entries(providers)) {
    if (!pc.enabled) continue;
    const models = (pc.models as string[]) ?? [];
    if (models.some((m) => model.startsWith(m.split("-")[0]))) return pn;
  }
  return cfg.default_provider ?? "openai";
}

function _build_url(base_url: string, model: string, ptype: string, api_key: string): string {
  const base = base_url.replace(/\/+$/, "");
  if (ptype === "anthropic") return `${base}/v1/messages`;
  if (ptype === "google") return `${base}/v1beta/models/${model}:generateContent?key=${api_key}`;
  return `${base}/v1/chat/completions`;
}

function _to_anthropic(body: Record<string, any>): Record<string, any> {
  const msgs = body.messages ?? [];
  let sysText: string | null = null;
  const conv: Record<string, any>[] = [];
  for (const m of msgs) {
    if (m.role === "system") {
      sysText = m.content;
    } else {
      conv.push({ role: m.role, content: m.content });
    }
  }
  const r: Record<string, any> = { model: body.model ?? "", messages: conv, max_tokens: body.max_tokens ?? 4096 };
  if (sysText) r.system = sysText;
  if (body.temperature != null) r.temperature = body.temperature;
  if (body.top_p != null) r.top_p = body.top_p;
  if (body.stream) r.stream = true;
  return r;
}

function _to_google(body: Record<string, any>): Record<string, any> {
  const msgs = body.messages ?? [];
  let sysInst: Record<string, any> | null = null;
  const contents: Record<string, any>[] = [];
  for (const m of msgs) {
    if (m.role === "system") {
      sysInst = { parts: [{ text: m.content }] };
    } else if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      contents.push({ role: "model", parts: [{ text: m.content }] });
    }
  }
  const r: Record<string, any> = { contents };
  if (sysInst) r.systemInstruction = sysInst;
  const gc: Record<string, any> = {};
  if (body.temperature != null) gc.temperature = body.temperature;
  if (body.top_p != null) gc.topP = body.top_p;
  if (body.max_tokens != null) gc.maxOutputTokens = body.max_tokens;
  if (Object.keys(gc).length) r.generationConfig = gc;
  return r;
}

function _from_anthropic(resp: Record<string, any>, model: string): Record<string, any> {
  const text = (resp.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text ?? "").join("");
  const u = resp.usage ?? {};
  return {
    id: `chatcmpl-${resp.id ?? "x"}`, object: "chat.completion", created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: u.input_tokens ?? 0, completion_tokens: u.output_tokens ?? 0, total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0) },
  };
}

function _from_google(resp: Record<string, any>, model: string): Record<string, any> {
  const cands = resp.candidates ?? [];
  let text = "";
  if (cands.length) {
    for (const p of cands[0].content?.parts ?? []) {
      text += p.text ?? "";
    }
  }
  const u = resp.usageMetadata ?? {};
  const now = Math.floor(Date.now() / 1000);
  return {
    id: `chatcmpl-g-${now}`, object: "chat.completion", created: now,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: u.promptTokenCount ?? 0, completion_tokens: u.candidatesTokenCount ?? 0, total_tokens: u.totalTokenCount ?? 0 },
  };
}

function _anthropic_stream_chunk(dataStr: string, model: string): Record<string, any> | null {
  let d: Record<string, any>;
  try { d = JSON.parse(dataStr); } catch { return null; }
  const t = d.type ?? "";
  const now = Math.floor(Date.now() / 1000);
  if (t === "content_block_delta") {
    return { id: `chatcmpl-${d.id ?? "s"}`, object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta: { content: d.delta?.text ?? "" }, finish_reason: null }] };
  }
  if (t === "message_delta") {
    const stop = d.delta?.stop_reason;
    if (stop) {
      return { id: `chatcmpl-${d.id ?? "s"}`, object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    }
  }
  return null;
}

function _make_log(model: string, provider: string, stream: boolean, ip: string): RequestLog {
  return {
    id: crypto.randomUUID().slice(0, 8),
    timestamp: Date.now() / 1000,
    provider, model, stream, status: "pending",
    latency_ms: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
    error: "", client_ip: ip, simulation: "", api_key_used: "",
  };
}

function _finish_log(log: RequestLog, start: number, result?: Record<string, any>, err?: any): void {
  log.latency_ms = (Date.now() / 1000 - start) * 1000;
  if (err) {
    log.status = "error";
    log.error = String(err).slice(0, 200);
  } else {
    log.status = "success";
    if (result) {
      const u = result.usage ?? {};
      log.prompt_tokens = u.prompt_tokens ?? 0;
      log.completion_tokens = u.completion_tokens ?? 0;
      log.total_tokens = u.total_tokens ?? 0;
    }
  }
  req_log.add(log);
}

export async function forward(body: Record<string, any>, ip = "", simHeaders?: Record<string, string>): Promise<Record<string, any>> {
  const cfg = load();
  const model = body.model ?? "";
  const provider = _detect_provider(model, cfg);
  if (!provider || !(provider in (cfg.providers ?? {}))) throw new Error(`找不到模型 '${model}' 对应的可用供应商`);

  const pc = cfg.providers[provider];
  if (!pc.enabled) throw new Error(`供应商 '${provider}' 未启用`);

  const ptype = pc.provider_type ?? "openai";
  const apiKey = get_api_key(provider);
  if (!apiKey && ptype !== "google") throw new Error(`供应商 '${provider}' 未配置 API Key`);

  const actual = resolve_model(model, provider, cfg);
  const rb = JSON.parse(JSON.stringify(body));
  rb.model = actual;

  const log = _make_log(model, provider, body.stream ?? false, ip);
  log.api_key_used = apiKey.length > 8 ? apiKey.slice(0, 8) + "..." : apiKey;
  const t0 = Date.now() / 1000;

  let finished = false;
  try {
    const url = _build_url(pc.base_url, actual, ptype, apiKey);
    const authType = _get_auth_type(pc);
    const headersFn = TYPE_HEADERS[authType] ?? ((k: string) => ({ Authorization: `Bearer ${k}`, "Content-Type": "application/json" }));
    const headers = headersFn(apiKey);
    if (simHeaders) Object.assign(headers, simHeaders);

    let reqBody: Record<string, any>;
    if (ptype === "anthropic") reqBody = _to_anthropic(rb);
    else if (ptype === "google") reqBody = _to_google(rb);
    else reqBody = rb;

    const resp = await fetch(url, { method: "POST", headers, body: JSON.stringify(reqBody), signal: AbortSignal.timeout(300_000) });
    if (!resp.ok) {
      let detail = resp.statusText;
      try { detail = (await resp.text()).slice(0, 300); } catch {}
      _finish_log(log, t0, undefined, new Error(`HTTP ${resp.status}`));
      finished = true;
      throw new Error(`上游 ${provider} 返回 ${resp.status}: ${detail}`);
    }
    const raw = await resp.json();

    let result: Record<string, any>;
    if (ptype === "anthropic") result = _from_anthropic(raw, model);
    else if (ptype === "google") result = _from_google(raw, model);
    else {
      result = raw;
      result.model = model;
    }

    _finish_log(log, t0, result);
    return result;
  } catch (e) {
    if (!finished) _finish_log(log, t0, undefined, e);
    throw e;
  }
}

export async function* stream_forward(body: Record<string, any>, ip = "", simHeaders?: Record<string, string>): AsyncGenerator<Uint8Array> {
  const cfg = load();
  const model = body.model ?? "";
  const provider = _detect_provider(model, cfg);
  if (!provider || !(provider in (cfg.providers ?? {}))) throw new Error(`找不到模型 '${model}' 对应的可用供应商`);

  const pc = cfg.providers[provider];
  if (!pc.enabled) throw new Error(`供应商 '${provider}' 未启用`);

  const ptype = pc.provider_type ?? "openai";
  const apiKey = get_api_key(provider);
  if (!apiKey && ptype !== "google") throw new Error(`供应商 '${provider}' 未配置 API Key`);

  const actual = resolve_model(model, provider, cfg);
  const rb = JSON.parse(JSON.stringify(body));
  rb.model = actual;

  const log = _make_log(model, provider, true, ip);
  log.api_key_used = apiKey.length > 8 ? apiKey.slice(0, 8) + "..." : apiKey;
  const t0 = Date.now() / 1000;

  try {
    const url = _build_url(pc.base_url, actual, ptype, apiKey);
    const authType = _get_auth_type(pc);
    const headersFn = TYPE_HEADERS[authType] ?? ((k: string) => ({ Authorization: `Bearer ${k}`, "Content-Type": "application/json" }));
    const headers = headersFn(apiKey);
    if (simHeaders) Object.assign(headers, simHeaders);

    let reqBody: Record<string, any>;
    if (ptype === "anthropic") {
      reqBody = _to_anthropic(rb);
      reqBody.stream = true;
    } else if (ptype === "google") {
      reqBody = _to_google(rb);
    } else {
      reqBody = { ...rb };
      reqBody.stream = true;
    }

    const resp = await fetch(url, { method: "POST", headers, body: JSON.stringify(reqBody), signal: AbortSignal.timeout(300_000) });
    if (!resp.ok) {
      _finish_log(log, t0, undefined, new Error(`HTTP ${resp.status}`));
      const errMsg = `[Error] Upstream ${provider} returned ${resp.status}`;
      const now = Math.floor(Date.now() / 1000);
      const errChunk = { id: "chatcmpl-error", object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta: { role: "assistant", content: errMsg }, finish_reason: null }] };
      yield new TextEncoder().encode(`data: ${JSON.stringify(errChunk)}\n\n`);
      const doneChunk = { id: "chatcmpl-error", object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
      yield new TextEncoder().encode(`data: ${JSON.stringify(doneChunk)}\n\n`);
      yield new TextEncoder().encode("data: [DONE]\n\n");
      return;
    }

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (ptype === "anthropic") {
          if (trimmed.startsWith("event:")) continue;
          if (trimmed.startsWith("data: ")) {
            const payload = trimmed.slice(6).trim();
            if (payload === "[DONE]") {
              yield new TextEncoder().encode("data: [DONE]\n\n");
              return;
            }
            const chunk = _anthropic_stream_chunk(payload, model);
            if (chunk) yield new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        } else {
          if (trimmed.startsWith("data: ")) {
            const payload = trimmed.slice(6).trim();
            if (payload === "[DONE]") {
              yield new TextEncoder().encode("data: [DONE]\n\n");
              return;
            }
            try {
              const chunk = JSON.parse(payload);
              if ("model" in chunk) chunk.model = model;
              yield new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
            } catch {
              yield new TextEncoder().encode(`${trimmed}\n\n`);
            }
          } else if (trimmed.startsWith(":")) {
            continue;
          }
        }
      }
    }

    if (buffer.trim()) {
      const trimmed = buffer.trim();
      if (ptype === "anthropic" && trimmed.startsWith("data: ")) {
        const payload = trimmed.slice(6).trim();
        if (payload !== "[DONE]") {
          const chunk = _anthropic_stream_chunk(payload, model);
          if (chunk) yield new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
        } else {
          yield new TextEncoder().encode("data: [DONE]\n\n");
        }
      } else if (ptype !== "anthropic" && trimmed.startsWith("data: ")) {
        const payload = trimmed.slice(6).trim();
        if (payload === "[DONE]") {
          yield new TextEncoder().encode("data: [DONE]\n\n");
        } else {
          try {
            const chunk = JSON.parse(payload);
            if ("model" in chunk) chunk.model = model;
            yield new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
          } catch {
            yield new TextEncoder().encode(`${trimmed}\n\n`);
          }
        }
      }
    }

    _finish_log(log, t0);
  } catch (e) {
    _finish_log(log, t0, undefined, e);
    const now = Math.floor(Date.now() / 1000);
    const errContent = e instanceof Error ? `[Error] ${e.message.slice(0, 200)}` : `[Error] ${String(e).slice(0, 200)}`;
    const errChunk = { id: "chatcmpl-error", object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta: { role: "assistant", content: errContent }, finish_reason: null }] };
    yield new TextEncoder().encode(`data: ${JSON.stringify(errChunk)}\n\n`);
    const doneChunk = { id: "chatcmpl-error", object: "chat.completion.chunk", created: now, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    yield new TextEncoder().encode(`data: ${JSON.stringify(doneChunk)}\n\n`);
    yield new TextEncoder().encode("data: [DONE]\n\n");
  }
}

export async function fetch_models(provider_name: string): Promise<Record<string, any>[]> {
  const cfg = load();
  if (!(provider_name in (cfg.providers ?? {}))) throw new Error(`供应商 '${provider_name}' 不存在`);
  const pc = cfg.providers[provider_name];
  const base = (pc.base_url as string).replace(/\/+$/, "");
  const key = get_api_key(provider_name);
  const ptype = pc.provider_type ?? "openai";
  const authType = _get_auth_type(pc);

  let url: string;
  let hdrs: Record<string, string>;

  if (ptype === "anthropic") {
    if (authType === "anthropic-bearer") {
      url = `${base}/v1/models`; hdrs = { Authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01" };
    } else {
      url = `${base}/v1/models`; hdrs = { "x-api-key": key, "anthropic-version": "2023-06-01" };
    }
  } else if (ptype === "google") {
    url = `${base}/v1beta/models?key=${key}`; hdrs = {};
  } else {
    url = `${base}/v1/models`; hdrs = { Authorization: `Bearer ${key}` };
  }

  try {
    const resp = await fetch(url, { headers: hdrs, signal: AbortSignal.timeout(15_000) });
    if (!resp.ok) return [];
    const data = await resp.json();
    if (ptype === "google") {
      return (data.models ?? [])
        .filter((m: any) => !(m.name ?? "").toLowerCase().includes("embedding"))
        .map((m: any) => ({ id: (m.name ?? "").replace("models/", ""), owned_by: provider_name }));
    }
    return data.data ?? [];
  } catch (e) {
    console.warn(`Fetch models failed for ${provider_name}: ${e}`);
    return [];
  }
}
