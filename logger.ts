export interface RequestLog {
  id: string;
  timestamp: number;
  provider: string;
  model: string;
  stream: boolean;
  status: string;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  error: string;
  client_ip: string;
  simulation: string;
  api_key_used: string;
}

export class RequestLogger {
  max_logs: number;
  logs: RequestLog[];
  _stats: Record<string, any>;
  _key_stats: Record<string, Record<string, any>>;

  constructor(max_logs = 500) {
    this.max_logs = max_logs;
    this.logs = [];
    this._stats = {
      total_requests: 0, total_tokens: 0,
      provider_stats: {}, model_stats: {},
      simulation_stats: { claude_code: 0, codex: 0 },
    };
    this._key_stats = {};
  }

  add(log: RequestLog): void {
    this.logs.push(log);
    if (this.logs.length > this.max_logs) {
      this.logs = this.logs.slice(-this.max_logs);
    }
    this._stats.total_requests += 1;
    this._stats.total_tokens += log.total_tokens;
    if (log.provider) {
      this._stats.provider_stats[log.provider] = (this._stats.provider_stats[log.provider] ?? 0) + 1;
    }
    if (log.model) {
      this._stats.model_stats[log.model] = (this._stats.model_stats[log.model] ?? 0) + 1;
    }
    if (log.simulation) {
      this._stats.simulation_stats[log.simulation] = (this._stats.simulation_stats[log.simulation] ?? 0) + 1;
    }
    if (log.api_key_used && log.status === "success") {
      if (!this._key_stats[log.api_key_used]) {
        this._key_stats[log.api_key_used] = {
          provider: log.provider, requests: 0,
          prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
        };
      }
      const ks = this._key_stats[log.api_key_used];
      ks.requests += 1;
      ks.prompt_tokens += log.prompt_tokens;
      ks.completion_tokens += log.completion_tokens;
      ks.total_tokens += log.total_tokens;
    }
  }

  recent(limit = 50): Record<string, any>[] {
    return this.logs.slice(-limit).map((l) => ({
      id: l.id, timestamp: l.timestamp, provider: l.provider, model: l.model,
      stream: l.stream, status: l.status, latency_ms: Math.round(l.latency_ms * 10) / 10,
      prompt_tokens: l.prompt_tokens, completion_tokens: l.completion_tokens,
      total_tokens: l.total_tokens, error: l.error, client_ip: l.client_ip,
      simulation: l.simulation,
    }));
  }

  stats(): Record<string, any> {
    return { ...this._stats };
  }

  key_stats(): Record<string, any> {
    const result: Record<string, any> = {};
    for (const [keyFingerprint, ks] of Object.entries(this._key_stats)) {
      result[keyFingerprint] = {
        provider: ks.provider,
        requests: ks.requests,
        prompt_tokens: ks.prompt_tokens,
        completion_tokens: ks.completion_tokens,
        total_tokens: ks.total_tokens,
      };
    }
    return result;
  }
}

export const req_log = new RequestLogger();
