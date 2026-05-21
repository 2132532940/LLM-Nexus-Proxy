import { join } from "https://deno.land/std@0.224.0/path/mod.ts";

const DIR = join(new URL(".", import.meta.url).pathname, "data");
const FILE = join(DIR, "config.json");

const _keyCounters: Record<string, number> = {};

export const DEFAULT: Record<string, any> = {
  server: { host: "0.0.0.0", port: 7878, api_prefix: "/v1" },
  auth: {
    enabled: true,
    api_key: "sk-proxy-default",
    admin_key: "",
  },
  providers: {
    openai: {
      enabled: true, api_keys: [] as string[], base_url: "https://api.openai.com",
      provider_type: "openai",
      models: ["gpt-4o", "gpt-4o-mini", "gpt-3.5-turbo", "o1", "o1-mini", "o3-mini"],
      model_aliases: {} as Record<string, string>,
    },
    anthropic: {
      enabled: true, api_keys: [] as string[], base_url: "https://api.anthropic.com",
      provider_type: "anthropic",
      models: ["claude-sonnet-4-20250514", "claude-3-5-sonnet-20241022", "claude-3-5-haiku-20241022", "claude-3-opus-20240229"],
      model_aliases: {} as Record<string, string>,
    },
    google: {
      enabled: true, api_keys: [] as string[], base_url: "https://generativelanguage.googleapis.com",
      provider_type: "google",
      models: ["gemini-2.5-pro", "gemini-2.0-flash", "gemini-2.0-flash-lite"],
      model_aliases: {} as Record<string, string>,
    },
    deepseek: {
      enabled: true, api_keys: [] as string[], base_url: "https://api.deepseek.com",
      provider_type: "openai",
      models: ["deepseek-chat", "deepseek-reasoner"],
      model_aliases: {} as Record<string, string>,
    },
  },
  model_aliases: {} as Record<string, string>,
  default_provider: "openai",
  simulation: {
    claude_code: { enabled: false, system_prompt: "" },
    codex: { enabled: false, system_prompt: "" },
  },
  rate_limit: { enabled: false, requests_per_minute: 60, tokens_per_minute: 100000 },
  logging: { enabled: true, level: "INFO" },
};

export function _merge(base: Record<string, any>, override: Record<string, any>): Record<string, any> {
  const r = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (k in r && typeof r[k] === "object" && r[k] !== null && !Array.isArray(r[k]) && typeof v === "object" && v !== null && !Array.isArray(v)) {
      r[k] = _merge(r[k], v);
    } else {
      r[k] = v;
    }
  }
  return r;
}

function _ensure(): void {
  try { Deno.mkdirSync(DIR, { recursive: true }); } catch (_) {}
}

export function load(): Record<string, any> {
  _ensure();
  try {
    const text = Deno.readTextFileSync(FILE);
    return _merge(DEFAULT, JSON.parse(text));
  } catch {
    save(DEFAULT);
    return { ...DEFAULT };
  }
}

export function save(cfg: Record<string, any>): void {
  _ensure();
  Deno.writeTextFileSync(FILE, JSON.stringify(cfg, null, 2));
}

export function add_provider(name: string, cfg: Record<string, any>): boolean {
  const c = load();
  if (name in (c.providers ?? {})) return false;
  if (!c.providers) c.providers = {};
  c.providers[name] = {
    enabled: cfg.enabled ?? true,
    api_keys: cfg.api_keys ?? [],
    base_url: cfg.base_url ?? "",
    provider_type: cfg.provider_type ?? "openai",
    models: cfg.models ?? [],
    model_aliases: cfg.model_aliases ?? {},
  };
  save(c);
  return true;
}

export function del_provider(name: string): boolean {
  const c = load();
  if (!(name in (c.providers ?? {}))) return false;
  delete c.providers[name];
  save(c);
  return true;
}

export function update_provider(name: string, updates: Record<string, any>): boolean {
  const c = load();
  if (!(name in (c.providers ?? {}))) return false;
  if (updates.api_keys) {
    const existing: string[] = c.providers[name].api_keys ?? [];
    updates.api_keys = updates.api_keys.map((nk: string, i: number) => {
      if (!nk || nk.includes("****")) return existing[i] ?? "";
      return nk;
    });
  }
  Object.assign(c.providers[name], updates);
  save(c);
  return true;
}

export function set_provider_models(name: string, models: string[]): boolean {
  const c = load();
  if (!(name in (c.providers ?? {}))) return false;
  c.providers[name].models = models;
  save(c);
  return true;
}

export function set_provider_aliases(name: string, aliases: Record<string, string>): boolean {
  const c = load();
  if (!(name in (c.providers ?? {}))) return false;
  c.providers[name].model_aliases = aliases;
  save(c);
  return true;
}

export function set_global_aliases(aliases: Record<string, string>): void {
  const c = load();
  c.model_aliases = aliases;
  save(c);
}

export function update_sim(sim_type: string, updates: Record<string, any>): boolean {
  const c = load();
  if (!(sim_type in (c.simulation ?? {}))) return false;
  Object.assign(c.simulation[sim_type], updates);
  save(c);
  return true;
}

export function update_auth(updates: Record<string, any>): void {
  const c = load();
  if (!c.auth) c.auth = {};
  Object.assign(c.auth, updates);
  save(c);
}

export function resolve_model(model: string, provider: string, cfg: Record<string, any>): string {
  let bare = model;
  if (model.includes("/")) {
    const idx = model.indexOf("/");
    const pn = model.slice(0, idx);
    const m = model.slice(idx + 1);
    if (pn === provider) bare = m;
  }
  const pAliases = cfg.providers?.[provider]?.model_aliases ?? {};
  if (bare in pAliases) return pAliases[bare];
  const gAliases = cfg.model_aliases ?? {};
  if (bare in gAliases) return gAliases[bare];
  return bare;
}

export function get_api_key(provider: string): string {
  const cfg = load();
  const pc = cfg.providers?.[provider] ?? {};
  let keys: string[] = pc.api_keys ?? [];
  const legacy: string = pc.api_key ?? "";
  if (legacy && !keys.length) keys = [legacy];
  keys = keys.filter((k) => k && !k.includes("****"));
  if (!keys.length) return "";
  if (keys.length === 1) return keys[0];
  const idx = _keyCounters[provider] ?? 0;
  _keyCounters[provider] = (idx + 1) % keys.length;
  return keys[idx];
}
