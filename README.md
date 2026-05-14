# LLM Nexus Proxy

大模型聚合统一转发 API 平台 — 将多个 LLM 供应商统一为 OpenAI 兼容格式，一键代理转发。

## 功能

- **统一转发**：OpenAI 格式请求自动路由，支持 OpenAI / Anthropic / Google 格式转换 + 流式
- **供应商管理**：增删供应商、多密钥轮询调度、远程/手动拉取模型
- **模型别名**：供应商级 + 全局别名映射
- **客户端伪装**：Claude Code / Codex 请求头 + system prompt 注入
- **密钥统计**：按密钥指纹统计请求次数和 Token 消耗
- **本地鉴权**：API Key 保护 `/v1/*`，Admin Key 保护 `/admin/*`
- **管理面板**：多页面网站，亮暗主题切换

## 快速开始

```bash
pip install -r requirements.txt
python start.py
```

服务默认监听 `http://0.0.0.0:7878`

## 项目结构

```
├── config.py        # 配置管理 + 供应商CRUD + 别名 + 密钥轮询
├── proxy.py         # 统一转发 + 格式转换 + 流式 + 认证推断
├── simulation.py    # Claude Code/Codex 伪装
├── logger.py        # 请求日志 + 密钥统计
├── server.py        # FastAPI + 鉴权中间件 + 所有API
├── start.py         # 启动入口
├── requirements.txt
├── static/
│   ├── style.css    # 共享样式
│   ├── app.js       # 共享JS（API请求、导航、主题）
│   ├── index.html   # 主页仪表盘
│   ├── providers.html       # 供应商列表
│   ├── provider-detail.html # 供应商详情
│   ├── simulation.html      # 客户端伪装
│   ├── logs.html            # 调用日志
│   ├── keystats.html        # 密钥统计
│   └── settings.html        # 系统设置
└── data/
    └── config.json  # 运行时配置（自动生成，不上传）
```

## API

- `POST /v1/chat/completions` — OpenAI 兼容转发
- `GET /v1/models` — 模型列表（供应商/模型ID 格式）
- `GET /admin/health` — 健康检查
- `GET /admin/stats` — 请求统计
- `GET /admin/key-stats` — 密钥 Token 统计
- `GET /admin/logs` — 请求日志
- `GET /admin/config` — 完整配置
- `POST /admin/provider` — 添加供应商
- `PUT /admin/provider/{name}` — 更新供应商
- `DELETE /admin/provider/{name}` — 删除供应商

## License

MIT
