import json
import logging
from typing import Dict, Any

from config import load, update_sim

logger = logging.getLogger(__name__)

CLAUDE_CODE_HEADERS = {
    "anthropic-beta": "interleaved-thinking-2025-05-06,code-interpreter-2025-05-06",
    "user-agent": "Claude-Code/1.0.0 (Anthropic; Desktop)",
    "x-client-type": "claude-code",
    "x-api-source": "claude-code-desktop",
}

CODEX_HEADERS = {
    "user-agent": "Codex/1.0.0 (OpenAI; CLI)",
    "x-client-type": "codex",
    "x-api-source": "codex-cli",
    "openai-organization": "org-codex",
    "openai-beta": "codex=2025-05-13",
}

CLAUDE_CODE_HINT = (
    "The user is interacting with you via the Claude Code desktop application. "
    "You have access to file system operations, terminal commands, and code editing tools "
    "in the user's local development environment."
)

CODEX_HINT = (
    "The user is interacting with you via the Codex CLI agent. "
    "You have access to a sandboxed execution environment with shell access, "
    "file operations, and code patching capabilities."
)


def _inject_system(messages: list, hint: str):
    has_sys = any(m.get("role") == "system" for m in messages)
    if has_sys:
        for i, m in enumerate(messages):
            if m["role"] == "system":
                messages[i]["content"] = hint + "\n\n" + m["content"]
                break
    else:
        messages.insert(0, {"role": "system", "content": hint})


def apply(body: Dict[str, Any]) -> tuple[Dict[str, Any], Dict[str, str], str]:
    cfg = load()
    sim = cfg.get("simulation", {})
    cc_on = sim.get("claude_code", {}).get("enabled", False)
    cx_on = sim.get("codex", {}).get("enabled", False)

    if not cc_on and not cx_on:
        return body, {}, ""

    if cc_on and cx_on:
        mode = "claude_code" if "claude" in body.get("model", "").lower() else "codex"
    elif cc_on:
        mode = "claude_code"
    else:
        mode = "codex"

    modified = json.loads(json.dumps(body))
    messages = modified.setdefault("messages", [])

    if mode == "claude_code":
        custom = sim["claude_code"].get("system_prompt", "")
        _inject_system(messages, custom if custom else CLAUDE_CODE_HINT)
        modified.setdefault("metadata", {})["client_type"] = "claude-code"
        return modified, dict(CLAUDE_CODE_HEADERS), "claude_code"
    else:
        custom = sim["codex"].get("system_prompt", "")
        _inject_system(messages, custom if custom else CODEX_HINT)
        modified.setdefault("metadata", {})["client_type"] = "codex"
        return modified, dict(CODEX_HEADERS), "codex"


def status() -> Dict[str, Any]:
    cfg = load()
    sim = cfg.get("simulation", {})
    return {
        "claude_code": {
            "enabled": sim.get("claude_code", {}).get("enabled", False),
            "desc": "伪装为 Claude Code 桌面客户端，注入专用请求头、客户端元数据和系统提示",
            "headers": {k: (v[:30] + "..." if len(v) > 30 else v) for k, v in CLAUDE_CODE_HEADERS.items()},
            "default_hint": CLAUDE_CODE_HINT,
            "custom_prompt": sim.get("claude_code", {}).get("system_prompt", ""),
        },
        "codex": {
            "enabled": sim.get("codex", {}).get("enabled", False),
            "desc": "伪装为 Codex CLI 代理，注入专用请求头、客户端元数据和系统提示",
            "headers": {k: (v[:30] + "..." if len(v) > 30 else v) for k, v in CODEX_HEADERS.items()},
            "default_hint": CODEX_HINT,
            "custom_prompt": sim.get("codex", {}).get("system_prompt", ""),
        }
    }


def toggle(sim_type: str, enabled: bool) -> bool:
    return update_sim(sim_type, {"enabled": enabled})


def set_prompt(sim_type: str, prompt: str) -> bool:
    return update_sim(sim_type, {"system_prompt": prompt})
