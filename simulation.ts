import { load, update_sim } from "./config.ts";

export const CLAUDE_CODE_HEADERS: Record<string, string> = {
  "anthropic-beta": "interleaved-thinking-2025-05-06,code-interpreter-2025-05-06",
  "user-agent": "Claude-Code/1.0.0 (Anthropic; Desktop)",
  "x-client-type": "claude-code",
  "x-api-source": "claude-code-desktop",
};

export const CODEX_HEADERS: Record<string, string> = {
  "user-agent": "Codex/1.0.0 (OpenAI; CLI)",
  "x-client-type": "codex",
  "x-api-source": "codex-cli",
  "openai-organization": "org-codex",
  "openai-beta": "codex=2025-05-13",
};

export const CLAUDE_CODE_HINT =
  "The user is interacting with you via the Claude Code desktop application. " +
  "You have access to file system operations, terminal commands, and code editing tools " +
  "in the user's local development environment.";

export const CODEX_HINT =
  "The user is interacting with you via the Codex CLI agent. " +
  "You have access to a sandboxed execution environment with shell access, " +
  "file operations, and code patching capabilities.";

function _inject_system(messages: Record<string, any>[], hint: string): void {
  const hasSys = messages.some((m) => m.role === "system");
  if (hasSys) {
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === "system") {
        messages[i].content = hint + "\n\n" + messages[i].content;
        break;
      }
    }
  } else {
    messages.unshift({ role: "system", content: hint });
  }
}

export function apply(body: Record<string, any>): [Record<string, any>, Record<string, string>, string] {
  const cfg = load();
  const sim = cfg.simulation ?? {};
  const ccOn = sim.claude_code?.enabled ?? false;
  const cxOn = sim.codex?.enabled ?? false;

  if (!ccOn && !cxOn) return [body, {}, ""];

  let mode: string;
  if (ccOn && cxOn) {
    mode = (body.model ?? "").toLowerCase().includes("claude") ? "claude_code" : "codex";
  } else if (ccOn) {
    mode = "claude_code";
  } else {
    mode = "codex";
  }

  const modified = JSON.parse(JSON.stringify(body));
  if (!modified.messages) modified.messages = [];
  const messages = modified.messages;

  if (mode === "claude_code") {
    const custom = sim.claude_code?.system_prompt ?? "";
    _inject_system(messages, custom || CLAUDE_CODE_HINT);
    if (!modified.metadata) modified.metadata = {};
    modified.metadata.client_type = "claude-code";
    return [modified, { ...CLAUDE_CODE_HEADERS }, "claude_code"];
  } else {
    const custom = sim.codex?.system_prompt ?? "";
    _inject_system(messages, custom || CODEX_HINT);
    if (!modified.metadata) modified.metadata = {};
    modified.metadata.client_type = "codex";
    return [modified, { ...CODEX_HEADERS }, "codex"];
  }
}

export function status(): Record<string, any> {
  const cfg = load();
  const sim = cfg.simulation ?? {};
  return {
    claude_code: {
      enabled: sim.claude_code?.enabled ?? false,
      desc: "伪装为 Claude Code 桌面客户端，注入专用请求头、客户端元数据和系统提示",
      headers: Object.fromEntries(
        Object.entries(CLAUDE_CODE_HEADERS).map(([k, v]) => [k, v.length > 30 ? v.slice(0, 30) + "..." : v])
      ),
      default_hint: CLAUDE_CODE_HINT,
      custom_prompt: sim.claude_code?.system_prompt ?? "",
    },
    codex: {
      enabled: sim.codex?.enabled ?? false,
      desc: "伪装为 Codex CLI 代理，注入专用请求头、客户端元数据和系统提示",
      headers: Object.fromEntries(
        Object.entries(CODEX_HEADERS).map(([k, v]) => [k, v.length > 30 ? v.slice(0, 30) + "..." : v])
      ),
      default_hint: CODEX_HINT,
      custom_prompt: sim.codex?.system_prompt ?? "",
    },
  };
}

export function toggle(sim_type: string, enabled: boolean): boolean {
  return update_sim(sim_type, { enabled });
}

export function set_prompt(sim_type: string, prompt: string): boolean {
  return update_sim(sim_type, { system_prompt: prompt });
}
