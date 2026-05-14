import json
import threading
from pathlib import Path
from typing import Dict, Any, List

DIR = Path(__file__).parent / "data"
FILE = DIR / "config.json"

_key_counters: Dict[str, int] = {}
_counter_lock = threading.Lock()

DEFAULT = {
    "server": {"host": "0.0.0.0", "port": 7878, "api_prefix": "/v1"},
    "auth": {
        "enabled": True,
        "api_key": "sk-proxy-default",
        "admin_key": ""
    },
    "providers": {
        "openai": {
            "enabled": True, "api_keys": [], "base_url": "https://api.openai.com",
            "provider_type": "openai",
            "models": ["gpt-4o", "gpt-4o-mini", "gpt-3.5-turbo", "o1", "o1-mini", "o3-mini"],
            "model_aliases": {}
        },
        "anthropic": {
            "enabled": True, "api_keys": [], "base_url": "https://api.anthropic.com",
            "provider_type": "anthropic",
            "models": ["claude-sonnet-4-20250514", "claude-3-5-sonnet-20241022", "claude-3-5-haiku-20241022", "claude-3-opus-20240229"],
            "model_aliases": {}
        },
        "google": {
            "enabled": True, "api_keys": [], "base_url": "https://generativelanguage.googleapis.com",
            "provider_type": "google",
            "models": ["gemini-2.5-pro", "gemini-2.0-flash", "gemini-2.0-flash-lite"],
            "model_aliases": {}
        },
        "deepseek": {
            "enabled": True, "api_keys": [], "base_url": "https://api.deepseek.com",
            "provider_type": "openai",
            "models": ["deepseek-chat", "deepseek-reasoner"],
            "model_aliases": {}
        }
    },
    "model_aliases": {},
    "default_provider": "openai",
    "simulation": {
        "claude_code": {"enabled": False, "system_prompt": ""},
        "codex": {"enabled": False, "system_prompt": ""}
    },
    "rate_limit": {"enabled": False, "requests_per_minute": 60, "tokens_per_minute": 100000},
    "logging": {"enabled": True, "level": "INFO"}
}


def _merge(base: Dict, override: Dict) -> Dict:
    r = base.copy()
    for k, v in override.items():
        if k in r and isinstance(r[k], dict) and isinstance(v, dict):
            r[k] = _merge(r[k], v)
        else:
            r[k] = v
    return r


def _ensure():
    DIR.mkdir(parents=True, exist_ok=True)


def load() -> Dict[str, Any]:
    _ensure()
    if FILE.exists():
        with open(FILE, "r", encoding="utf-8") as f:
            return _merge(DEFAULT, json.load(f))
    save(DEFAULT)
    return DEFAULT.copy()


def save(cfg: Dict[str, Any]):
    _ensure()
    with open(FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)


def add_provider(name: str, cfg: Dict) -> bool:
    c = load()
    if name in c.get("providers", {}):
        return False
    c.setdefault("providers", {})[name] = {
        "enabled": cfg.get("enabled", True),
        "api_keys": cfg.get("api_keys", []),
        "base_url": cfg.get("base_url", ""),
        "provider_type": cfg.get("provider_type", "openai"),
        "models": cfg.get("models", []),
        "model_aliases": cfg.get("model_aliases", {})
    }
    save(c)
    return True


def del_provider(name: str) -> bool:
    c = load()
    if name not in c.get("providers", {}):
        return False
    del c["providers"][name]
    save(c)
    return True


def update_provider(name: str, updates: Dict) -> bool:
    c = load()
    if name not in c.get("providers", {}):
        return False
    c["providers"][name].update(updates)
    save(c)
    return True


def set_provider_models(name: str, models: List[str]) -> bool:
    c = load()
    if name not in c.get("providers", {}):
        return False
    c["providers"][name]["models"] = models
    save(c)
    return True


def set_provider_aliases(name: str, aliases: Dict[str, str]) -> bool:
    c = load()
    if name not in c.get("providers", {}):
        return False
    c["providers"][name]["model_aliases"] = aliases
    save(c)
    return True


def set_global_aliases(aliases: Dict[str, str]):
    c = load()
    c["model_aliases"] = aliases
    save(c)


def update_sim(sim_type: str, updates: Dict) -> bool:
    c = load()
    if sim_type not in c.get("simulation", {}):
        return False
    c["simulation"][sim_type].update(updates)
    save(c)
    return True


def update_auth(updates: Dict):
    c = load()
    c.setdefault("auth", {}).update(updates)
    save(c)


def resolve_model(model: str, provider: str, cfg: Dict) -> str:
    bare = model
    if "/" in model:
        pn, m = model.split("/", 1)
        if pn == provider:
            bare = m
    p_aliases = cfg["providers"].get(provider, {}).get("model_aliases", {})
    if bare in p_aliases:
        return p_aliases[bare]
    g_aliases = cfg.get("model_aliases", {})
    if bare in g_aliases:
        return g_aliases[bare]
    return bare


def get_api_key(provider: str) -> str:
    cfg = load()
    pc = cfg.get("providers", {}).get(provider, {})
    keys = pc.get("api_keys", [])
    legacy = pc.get("api_key", "")
    if legacy and not keys:
        keys = [legacy]
    keys = [k for k in keys if k and "****" not in k]
    if not keys:
        return ""
    if len(keys) == 1:
        return keys[0]
    with _counter_lock:
        idx = _key_counters.get(provider, 0)
        _key_counters[provider] = (idx + 1) % len(keys)
    return keys[idx]
