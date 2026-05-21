# LLM Nexus Proxy (Deno)

Deno 版本 — 大模型聚合统一转发 API 平台。

## 快速开始

```bash
deno run --allow-net --allow-read --allow-write server.ts
```

服务默认监听 `http://0.0.0.0:7878`

## 功能

与 Python 版完全对等：统一转发、供应商管理、密钥轮询、客户端伪装、密钥统计、管理面板。

## 项目结构

```
├── config.ts       # 配置管理 + 供应商CRUD + 别名 + 密钥轮询
├── proxy.ts        # 统一转发 + 格式转换 + 流式 + 认证推断
├── simulation.ts   # Claude Code/Codex 伪装
├── logger.ts       # 请求日志 + 密钥统计
├── server.ts       # Deno.serve 主入口 + 鉴权 + 静态文件
├── static/         # 前端页面（与 Python 版共用）
└── data/           # config.json（自动生成，不上传）
```

## License

MIT
