#!/usr/bin/env python3
import sys
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

if __name__ == "__main__":
    import uvicorn
    from config import load
    cfg = load()
    s = cfg.get("server", {})
    print(f"  LLM Nexus Proxy v2.0")
    print(f"  http://{s.get('host','0.0.0.0')}:{s.get('port',8787)}")
    print(f"  API: /v1/chat/completions  Admin: /admin/*")
    uvicorn.run("server:app", host=s.get("host", "0.0.0.0"), port=s.get("port", 8787), log_level="info")
