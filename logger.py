import time
import uuid
import logging
from typing import Dict, List, Optional, Any
from dataclasses import dataclass, field

logger = logging.getLogger(__name__)


@dataclass
class RequestLog:
    id: str = field(default_factory=lambda: str(uuid.uuid4())[:8])
    timestamp: float = field(default_factory=time.time)
    provider: str = ""
    model: str = ""
    stream: bool = False
    status: str = "pending"
    latency_ms: float = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    error: str = ""
    client_ip: str = ""
    simulation: str = ""
    api_key_used: str = ""


class RequestLogger:
    def __init__(self, max_logs: int = 500):
        self.max_logs = max_logs
        self.logs: List[RequestLog] = []
        self._stats: Dict[str, Any] = {
            "total_requests": 0, "total_tokens": 0,
            "provider_stats": {}, "model_stats": {},
            "simulation_stats": {"claude_code": 0, "codex": 0}
        }
        self._key_stats: Dict[str, Dict[str, Any]] = {}

    def add(self, log: RequestLog):
        self.logs.append(log)
        if len(self.logs) > self.max_logs:
            self.logs = self.logs[-self.max_logs:]
        self._stats["total_requests"] += 1
        self._stats["total_tokens"] += log.total_tokens
        if log.provider:
            self._stats["provider_stats"][log.provider] = self._stats["provider_stats"].get(log.provider, 0) + 1
        if log.model:
            self._stats["model_stats"][log.model] = self._stats["model_stats"].get(log.model, 0) + 1
        if log.simulation:
            self._stats["simulation_stats"][log.simulation] = self._stats["simulation_stats"].get(log.simulation, 0) + 1
        if log.api_key_used and log.status == "success":
            ks = self._key_stats.setdefault(log.api_key_used, {
                "provider": log.provider, "requests": 0,
                "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0
            })
            ks["requests"] += 1
            ks["prompt_tokens"] += log.prompt_tokens
            ks["completion_tokens"] += log.completion_tokens
            ks["total_tokens"] += log.total_tokens

    def recent(self, limit: int = 50) -> List[Dict]:
        return [
            {"id": l.id, "timestamp": l.timestamp, "provider": l.provider, "model": l.model,
             "stream": l.stream, "status": l.status, "latency_ms": round(l.latency_ms, 1),
             "prompt_tokens": l.prompt_tokens, "completion_tokens": l.completion_tokens,
             "total_tokens": l.total_tokens, "error": l.error, "client_ip": l.client_ip,
             "simulation": l.simulation}
            for l in self.logs[-limit:]
        ]

    def stats(self) -> Dict:
        return self._stats.copy()

    def key_stats(self) -> Dict:
        result = {}
        for key_fingerprint, ks in self._key_stats.items():
            result[key_fingerprint] = {
                "provider": ks["provider"],
                "requests": ks["requests"],
                "prompt_tokens": ks["prompt_tokens"],
                "completion_tokens": ks["completion_tokens"],
                "total_tokens": ks["total_tokens"]
            }
        return result


req_log = RequestLogger()
