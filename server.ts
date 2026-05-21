import { load, save, add_provider, del_provider, update_provider, set_provider_models, set_provider_aliases, set_global_aliases, update_auth, _merge } from "./config.ts";
import { forward, stream_forward, fetch_models } from "./proxy.ts";
import { apply as sim_apply, status as sim_status, toggle as sim_toggle, set_prompt as sim_set_prompt } from "./simulation.ts";
import { req_log } from "./logger.ts";
import { join, extname } from "https://deno.land/std@0.224.0/path/mod.ts";

const STATIC = join(new URL(".", import.meta.url).pathname, "static");

const MIME_MAP: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function _mask(key: string): string {
  if (!key) return "";
  return key.length > 8 ? key.slice(0, 4) + "****" + key.slice(-4) : "****";
}

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

async function readBody(req: Request): Promise<Record<string, any>> {
  return await req.json();
}

function getClientIP(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "";
}

const SKIP_AUTH = new Set(["/", "/admin/health"]);

async function serveStatic(pathname: string): Promise<Response | null> {
  if (pathname.startsWith("/static/")) {
    const filePath = join(STATIC, pathname.slice("/static/".length));
    try {
      const data = await Deno.readFile(filePath);
      const ext = extname(filePath);
      const ct = MIME_MAP[ext] ?? "application/octet-stream";
      return new Response(data, { headers: { "Content-Type": ct } });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  }
  return null;
}

async function serveHtmlPage(page: string): Promise<Response> {
  try {
    const html = await Deno.readTextFile(join(STATIC, `${page}.html`));
    return new Response(html, { headers: { "Content-Type": "text/html" } });
  } catch {
    return jsonResponse({ error: "Not Found" }, 404);
  }
}

const PAGES = new Set(["providers", "provider-detail", "simulation", "logs", "keystats", "settings"]);

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  // CORS preflight
  if (method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  // Auth middleware
  if (!SKIP_AUTH.has(path) && !path.startsWith("/static/")) {
    if (path.startsWith("/v1/")) {
      const cfg = load();
      const a = cfg.auth ?? {};
      if (a.enabled && a.api_key) {
        let token = req.headers.get("Authorization") ?? "";
        if (token.startsWith("Bearer ")) token = token.slice(7);
        if (token !== a.api_key) {
          return jsonResponse({ error: { message: "Invalid API key", type: "auth_error" } }, 401);
        }
      }
    } else if (path.startsWith("/admin/")) {
      const cfg = load();
      const a = cfg.auth ?? {};
      const ak = a.admin_key ?? "";
      if (ak) {
        let token = req.headers.get("Authorization") ?? "";
        if (token.startsWith("Bearer ")) token = token.slice(7);
        if (!token) token = url.searchParams.get("admin_key") ?? "";
        if (token !== ak) {
          return jsonResponse({ error: { message: "Invalid admin key", type: "auth_error" } }, 401);
        }
      }
    }
  }

  // Static files
  if (path.startsWith("/static/")) {
    const st = await serveStatic(path);
    if (st) return st;
    return new Response("Not Found", { status: 404 });
  }

  // Route: /
  if (path === "/" && method === "GET") {
    return await serveHtmlPage("index");
  }

  // Route: /{page}.html
  const pageMatch = path.match(/^\/([a-zA-Z0-9_-]+)\.html$/);
  if (pageMatch && method === "GET") {
    const page = pageMatch[1];
    if (PAGES.has(page)) return await serveHtmlPage(page);
    return jsonResponse({ error: "Not Found" }, 404);
  }

  // ===== v1 API =====

  if (path === "/v1/chat/completions" && method === "POST") {
    const body = await readBody(req);
    const model = body.model ?? "";
    if (!model) return jsonResponse({ error: { message: "model required", type: "invalid_request_error" } }, 400);

    const [modBody, simHdr, simMode] = sim_apply(body);
    const ip = getClientIP(req);

    if (modBody.stream) {
      const gen = stream_forward(modBody, ip, simHdr);
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for await (const chunk of gen) {
              controller.enqueue(chunk);
            }
          } catch (e) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: String(e) })}\n\n`));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "X-Simulation-Mode": simMode,
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    try {
      const result = await forward(modBody, ip, simHdr);
      if (simMode) result.simulation_mode = simMode;
      return jsonResponse(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("未配置") || msg.includes("未启用") || msg.includes("找不到")) {
        return jsonResponse({ error: { message: msg, type: "invalid_request_error" } }, 400);
      }
      return jsonResponse({ error: { message: msg, type: "upstream_error" } }, 502);
    }
  }

  if (path === "/v1/models" && method === "GET") {
    const cfg = load();
    const grouped: Record<string, string[]> = {};
    const allModels: Record<string, any>[] = [];
    const allIds = new Set<string>();

    for (const [pn, pc] of Object.entries(cfg.providers ?? {})) {
      if (!pc.enabled) continue;
      const ids: string[] = [];
      const seen = new Set<string>();
      for (const m of pc.models ?? []) {
        const mid = `${pn}/${m}`;
        allModels.push({ id: mid, object: "model", created: 0, owned_by: pn });
        ids.push(mid);
        seen.add(m);
        allIds.add(mid);
      }
      for (const [alias, target] of Object.entries(pc.model_aliases ?? {})) {
        if (!seen.has(alias)) {
          const mid = `${pn}/${alias}`;
          allModels.push({ id: mid, object: "model", created: 0, owned_by: pn, alias_of: `${pn}/${target}` });
          ids.push(`${mid} → ${pn}/${target}`);
          seen.add(alias);
          allIds.add(mid);
        }
      }
      if (ids.length) grouped[pn] = ids;
    }

    const proxyIds: string[] = [];
    for (const [alias, target] of Object.entries(cfg.model_aliases ?? {})) {
      if (!allIds.has(alias)) {
        allModels.push({ id: alias, object: "model", created: 0, owned_by: "proxy", alias_of: target });
        proxyIds.push(`${alias} → ${target}`);
      }
    }
    if (proxyIds.length) grouped.proxy = proxyIds;

    return jsonResponse({ object: "list", data: allModels, grouped });
  }

  // ===== Admin: Config =====

  if (path === "/admin/config" && method === "GET") {
    const cfg = load();
    return jsonResponse(cfg);
  }

  if (path === "/admin/config" && method === "PUT") {
    const body = await readBody(req);
    const cfg = load();
    save(_merge(cfg, body));
    return jsonResponse({ status: "ok" });
  }

  // ===== Admin: Auth =====

  if (path === "/admin/auth" && method === "GET") {
    const a = load().auth ?? {};
    return jsonResponse({ enabled: a.enabled ?? false, api_key_preview: _mask(a.api_key ?? ""), admin_key_preview: _mask(a.admin_key ?? "") });
  }

  if (path === "/admin/auth" && method === "PUT") {
    const body = await readBody(req);
    update_auth(body);
    return jsonResponse({ status: "ok" });
  }

  // ===== Admin: Providers CRUD =====

  if (path === "/admin/provider" && method === "POST") {
    const body = await readBody(req);
    const name = (body.name ?? "").trim();
    if (!name || !body.base_url) return jsonResponse({ error: { message: "name and base_url required" } }, 400);
    if (!add_provider(name, body)) return jsonResponse({ error: { message: `Provider '${name}' already exists` } }, 409);
    return jsonResponse({ status: "ok", name });
  }

  const provMatch = path.match(/^\/admin\/provider\/([^/]+)$/);
  if (provMatch) {
    const name = decodeURIComponent(provMatch[1]);
    if (method === "DELETE") {
      if (!del_provider(name)) return jsonResponse({ error: { message: `Provider '${name}' not found` } }, 404);
      return jsonResponse({ status: "ok" });
    }
    if (method === "PUT") {
      const body = await readBody(req);
      if (!update_provider(name, body)) return jsonResponse({ error: { message: `Provider '${name}' not found` } }, 404);
      return jsonResponse({ status: "ok" });
    }
  }

  const remoteModelsMatch = path.match(/^\/admin\/provider\/([^/]+)\/models\/remote$/);
  if (remoteModelsMatch && method === "GET") {
    const name = decodeURIComponent(remoteModelsMatch[1]);
    try {
      const ms = await fetch_models(name);
      return jsonResponse({ provider: name, models: ms, count: ms.length });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("不存在")) return jsonResponse({ error: { message: msg } }, 404);
      return jsonResponse({ error: { message: msg } }, 502);
    }
  }

  const modelsMatch = path.match(/^\/admin\/provider\/([^/]+)\/models$/);
  if (modelsMatch && method === "PUT") {
    const name = decodeURIComponent(modelsMatch[1]);
    const body = await readBody(req);
    if (!set_provider_models(name, body.models ?? [])) return jsonResponse({ error: { message: `Provider '${name}' not found` } }, 404);
    return jsonResponse({ status: "ok" });
  }

  const deleteModelMatch = path.match(/^\/admin\/provider\/([^/]+)\/models\/([^/]+)$/);
  if (deleteModelMatch && method === "DELETE") {
    const name = decodeURIComponent(deleteModelMatch[1]);
    const model = decodeURIComponent(deleteModelMatch[2]);
    const cfg = load();
    if (!(name in (cfg.providers ?? {}))) return jsonResponse({ error: { message: `Provider '${name}' not found` } }, 404);
    const models: string[] = cfg.providers[name].models ?? [];
    const idx = models.indexOf(model);
    if (idx === -1) return jsonResponse({ error: { message: `Model '${model}' not found` } }, 404);
    models.splice(idx, 1);
    set_provider_models(name, models);
    return jsonResponse({ status: "ok", removed: model });
  }

  const aliasesMatch = path.match(/^\/admin\/provider\/([^/]+)\/aliases$/);
  if (aliasesMatch) {
    const name = decodeURIComponent(aliasesMatch[1]);
    if (method === "GET") {
      const cfg = load();
      if (!(name in (cfg.providers ?? {}))) return jsonResponse({ error: "Not Found" }, 404);
      return jsonResponse({ aliases: cfg.providers[name].model_aliases ?? {} });
    }
    if (method === "PUT") {
      const body = await readBody(req);
      if (!set_provider_aliases(name, body.aliases ?? {})) return jsonResponse({ error: "Not Found" }, 404);
      return jsonResponse({ status: "ok" });
    }
  }

  if (path === "/admin/aliases" && method === "GET") {
    return jsonResponse({ aliases: load().model_aliases ?? {} });
  }
  if (path === "/admin/aliases" && method === "PUT") {
    const body = await readBody(req);
    set_global_aliases(body.aliases ?? {});
    return jsonResponse({ status: "ok" });
  }

  // ===== Admin: Simulation =====

  if (path === "/admin/simulation" && method === "GET") {
    return jsonResponse(sim_status());
  }

  const simToggleMatch = path.match(/^\/admin\/simulation\/([^/]+)\/toggle$/);
  if (simToggleMatch && method === "PUT") {
    const t = simToggleMatch[1];
    const body = await readBody(req);
    if (!sim_toggle(t, body.enabled ?? false)) return jsonResponse({ error: "Not Found" }, 404);
    return jsonResponse({ status: "ok", enabled: body.enabled });
  }

  const simPromptMatch = path.match(/^\/admin\/simulation\/([^/]+)\/prompt$/);
  if (simPromptMatch && method === "PUT") {
    const t = simPromptMatch[1];
    const body = await readBody(req);
    if (!sim_set_prompt(t, body.system_prompt ?? "")) return jsonResponse({ error: "Not Found" }, 404);
    return jsonResponse({ status: "ok" });
  }

  // ===== Admin: Logs & Stats =====

  if (path === "/admin/logs" && method === "GET") {
    const limit = parseInt(url.searchParams.get("limit") ?? "50");
    return jsonResponse({ logs: req_log.recent(limit) });
  }

  if (path === "/admin/stats" && method === "GET") {
    return jsonResponse(req_log.stats());
  }

  if (path === "/admin/key-stats" && method === "GET") {
    return jsonResponse({ keys: req_log.key_stats() });
  }

  if (path === "/admin/health" && method === "GET") {
    const cfg = load();
    const ps: Record<string, any> = {};
    for (const [n, c] of Object.entries(cfg.providers ?? {})) {
      const p = c as Record<string, any>;
      ps[n] = {
        enabled: p.enabled,
        has_key: Boolean((p.api_keys ?? []).length) || Boolean(p.api_key ?? ""),
        key_count: (p.api_keys ?? []).filter((k: string) => k).length || (p.api_key ? 1 : 0),
        models_count: (p.models ?? []).length,
        type: p.provider_type ?? "openai",
      };
    }
    return jsonResponse({ status: "ok", providers: ps, simulation: sim_status(), auth: { enabled: cfg.auth?.enabled ?? false } });
  }

  return jsonResponse({ error: "Not Found" }, 404);
}

// ===== Start Server =====
const cfg = load();
const s = cfg.server ?? {};
const host = s.host ?? "0.0.0.0";
const port = s.port ?? 7878;

console.log(`  LLM Nexus Proxy v2.0 (Deno)`);
console.log(`  http://${host}:${port}`);
console.log(`  API: /v1/chat/completions  Admin: /admin/*`);

Deno.serve({ hostname: host === "0.0.0.0" ? "0.0.0.0" : host, port }, handleRequest);
