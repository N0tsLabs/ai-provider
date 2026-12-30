# AI 控制室 · AI Provider Gateway

一个轻量、可自托管的个人 AI API 统一网关。把多个服务商的模型收拢到**一个地址、一组网关密钥**后面，同时对外提供 OpenAI 兼容与 Anthropic 兼容接口。

> Node.js 22 · TypeScript · Fastify · React 19 · ECharts 6 · SQLite

## 界面预览

![中控台总览](docs/screenshots/dashboard.png)

| 服务商与额度 | 模型列表 |
| :---: | :---: |
| ![服务商与额度](docs/screenshots/providers.png) | ![模型列表](docs/screenshots/models.png) |
| 多列小卡片展示状态、余额与套餐窗口 | 卡片网格、系列内按服务商优先级排序、搜索与来源标签 |

| 用量分析 | 对话测试 |
| :---: | :---: |
| ![用量分析](docs/screenshots/analytics.png) | ![对话测试](docs/screenshots/chat.png) |
| 紧凑指标条、三列明细图表与成本构成拆分 | 使用真实网关接口的 SSE 流式测试 |

| 请求日志 | 接入地址 |
| :---: | :---: |
| ![请求日志](docs/screenshots/logs.png) | ![接入地址](docs/screenshots/access.png) |
| 客户端来源、延迟、令牌用量与估算成本 | 并排地址与 Key、多列专属接口卡片 |

> 截图使用隔离环境中的演示数据，不包含真实密钥或请求记录。

## 特性

- **统一入口**：OpenAI Chat Completions、Responses、Anthropic Messages 与合并后的 `/v1/models`。
- **多服务商路由**：同名模型按优先级选择，同优先级按权重分配，失败自动降级；服务商专属入口不受统一入口模型勾选限制，直接使用该服务商全部可用模型。
- **模型别名组（多对一）**：把不同服务商的多个上游模型合并成一个自定义名称（例如 DeepSeek），客户端请求这个名称时按服务商优先级和健康状态路由，失败自动切换到组内下一家。服务商页面提供可搜索、多选、跨批次保留选择的可视化配置，不再手输目标 ID。
- **自动模型家族分组与优先级排序**：根据模型名称自动识别 Claude、DeepSeek、GPT、Qwen、Gemini、Llama 等系列。服务商选择模型时默认按系列分组并支持整组勾选；模型列表页也按系列展示为高密度卡片网格。**同一系列内的模型按最高来源服务商优先级从高到低排列**，优先级相同按模型 ID 稳定排序；每张卡片的来源标签按网关实际路由顺序展示（最高优先级带 ★，失败时按此顺序降级），多于两个来源时其余降级候选收进 `+N` 悬停提示。两处分组都提供「折叠全部 / 展开全部」按钮，并支持单独展开或收起任一模型系列。
- **协议转换**：OpenAI Chat、OpenAI Responses、Anthropic Messages 之间双向转换，覆盖流式、工具调用、推理内容、图片与用量。
- **服务商管理**：在面板中添加、编辑服务商，测试连接并勾选启用模型；支持自定义服务商、本地模型与模型目录。添加时选择服务商后直接显示其默认协议与 API 地址（可复制）；目录中省略 `api` 的厂商（如 Groq）使用网关内置端点，MiniMax 的 Anthropic 兼容端点也能正确识别并探测，不再误报“没有默认 API 端点”。服务商下拉框保留上次搜索词，选后重新打开不会重置；点击外部、Tab 或下拉箭头都能收起。
- **紧凑卡片网格**：服务商页使用自适应多列小卡片，1920 宽一排 5 张、1500 宽 4 张，1024 宽 2 张，窄屏自动变为单列。每张卡片只保留名称与状态、优先级与模型数量、余额 / 套餐窗口，底部固定显示近 24 小时本地用量和「配置查询 / 编辑 / 禁用 / 删除」操作；接口地址、模型标签、数据来源、余额分项与完整错误原因收进悬停提示或编辑弹窗。总览页改用紧凑的用量概览与服务商余额列表，不再重复铺开巨型卡片。
- **紧凑中控台**：总览页是两栏式仪表盘。左侧「用量概览」集中展示请求数、成功率、令牌、估算成本、平均延迟与可切换指标的用量趋势；右侧「服务商余额」统一列出每个服务商的余额、套餐窗口百分比、健康状态点与刷新入口。下方只保留 6 个高密度明细面板（模型 / 服务商 / 客户端 Top 6、令牌构成、成本构成、延迟分布）以及年度用量日历；详细维度筛选放在「用量分析」页，避免总览重复堆叠。
- **请求日志**：按服务商、模型、状态、协议筛选；记录延迟、用量、成本与客户端软件来源，支持实时刷新。优先识别应用自己的 User-Agent（DeepSeek Harness、WorkBuddy、Claude Code、Codex CLI、Pi、OpenCode、Command Code、MiniMax Code、GitHub Copilot、Qwen Code、Gemini CLI、Grok CLI 等常见工具），不会被 OpenAI / Anthropic SDK 的通用 `x-stainless-*` 头覆盖；未预置的应用也会显示其真实 UA 产品标识或完整 User-Agent。
- **对话测试**：左侧菜单保留独立对话测试页，可选择任意已启用模型发送消息，流式显示回复与思考过程，可停止、清空与复制。
- **模型列表与接入**：独立「模型列表」可搜索、按服务商筛选，1920 宽一排 5 张、1500 宽 4 张、1024 宽 2 张、移动端单列的小卡片网格；每张卡片底部操作顺序严格为「复制 → 轻量测试 → 对话测试」，轻量测试只发送极小请求并在卡片内返回连通性、实际服务商与延迟；卡片同时显示上下文长度、推理/工具/别名/重名徽章与来源优先级标签。独立「接入地址」页将 OpenAI / Claude 接口地址与网关 API Key 两张卡片并排，服务商专属接口以多列小卡展示（模型数量收进卡片头部，保留独立 OpenAI / Claude 地址复制），可修改自定义网关 API Key。
- **信息密度**：用量分析页使用紧凑的四项指标条、3 列（1024 宽 2 列、移动端单列）高密度明细图表与紧凑明细表；请求日志保持可筛选的表格视图与详情抽屉；总览页使用两栏用量/余额仪表盘，避免多屏重复卡片。
- **个人使用体验**：浅色 / VS Code 深色主题、中文界面、单进程运行、无 Redis 或外部数据库依赖。
- **余额与套餐额度**：服务商卡片直接显示当前账户余额或订阅限制（套餐状态、余额、5 小时滚动 / 每周 / 每月窗口的已用数值与进度条）；上游失败保留上次快照，凭据缺失或不支持公开查询时用简短状态提示原因，卡片底部始终保留本网关近 24 小时本地用量。每张卡片都可打开「配置查询」，切换自动预设、自定义 JSON 接口或关闭查询；自定义支持请求地址、方式与 JSON 请求体、多种凭据发送方式、独立凭据、JSON 层级路径、余额分项、套餐窗口、数值换算，并可在保存前在线测试预览。
- **服务商启用 / 禁用**：服务商卡片提供一键禁用。禁用后立即退出统一路由、自动降级、模型列表和专属接口，但配置、凭据、余额快照和本地用量保留；重新启用立即热加载恢复。
- **开箱即用**：`npm start` 发现缺少构建产物或源码比产物更新时自动构建，缺少 `.env` / `config.yaml` 时自动生成安全默认文件；管理员密码在首次打开面板时由你自行设置。

## 快速开始

### Docker Compose（推荐）

需要 Docker Engine / Docker Desktop 与 Compose v2。

```bash
cp .env.example .env       # 将 GATEWAY_CLIENT_KEY 改为随机长字符串；其他上游凭据按需填写
docker compose up -d --build
docker compose ps
```

访问 `http://127.0.0.1:8787/admin`，**首次打开时在网页中设置自己的管理员密码**，以后使用该密码登录。停止服务：

```bash
docker compose down
```

- 容器内部固定监听 `8787`，宿主机端口由 `.env` 的 `GATEWAY_BIND_PORT` 控制。
- `gateway-config` 命名卷保存配置，`gateway-data` 命名卷保存 SQLite 日志与模型缓存。
- 首次启动使用示例配置；之后可以直接在管理面板中配置服务商。左侧菜单顺序为：总览、模型列表、对话测试、服务商、用量分析、请求日志、接入地址。
- 升级时重新执行 `docker compose up -d --build`，命名卷中的数据会保留。

### 本地运行

需要 Node.js 22.5 或更高版本。

```bash
npm ci
npm start
```

`npm ci` 后直接运行 `npm start` 即可（缺少构建产物时会自动构建，不需要手动执行 `npm run build`）：

- 如果缺少 `dist/` 或 `dist-admin/` 构建产物，或源码更新后旧产物已过期，会自动构建后端与管理面板。
- 如果缺少 `.env`，会自动生成随机客户端密钥，并写入默认端口 `8787`。需要改端口时只改 `.env` 的 `GATEWAY_PORT` 后重启。
- 如果缺少 `config.yaml`，会自动生成可直接启动的最小配置。
- 已有 `.env`、`config.yaml` 不会被覆盖；真实配置和密钥仍由你掌控。
- 首次打开管理面板时没有默认密码：由你在网页中填写管理员密码并确认。密码以加盐哈希保存到 `data/admin-auth.json`，之后每次登录和重启都继续使用这个密码。
- 还没有配置任何服务商时，设置密码后会自动进入「服务商」页面，引导你添加第一个服务商，而不是展示空白总览。

启动后：

| 用途 | 地址 / 凭据 |
| --- | --- |
| 管理面板 | `http://127.0.0.1:8787/admin` |
| OpenAI 兼容接口 | `http://127.0.0.1:8787/v1` |
| Anthropic 兼容接口 | `http://127.0.0.1:8787`（SDK 自动追加 `/v1/messages`） |
| 模型列表 | `GET /v1/models` |
| 健康检查 | `GET /healthz` |
| 客户端密钥 | `gateway.client_keys` 中的任意一个 |
| 管理员密码 | 首次打开管理面板时在网页中自行设置（之后就是这个密码） |

### 环境变量

完整模板见 [.env.example](.env.example)。

| 变量 | 说明 |
| --- | --- |
| `GATEWAY_CLIENT_KEY` | 调用网关的客户端密钥 |
| `GATEWAY_PORT` | 网关监听端口，默认 `8787`；修改 `.env` 后重启生效 |
| `GATEWAY_BIND_PORT` | Docker Compose 映射到宿主机的端口 |
| `OPENAI_API_KEY`、`ANTHROPIC_API_KEY` 等 | 供 `config.yaml` 中 `${VAR}` 引用的上游凭据 |

## 配置简介

日常使用**不需要手动编辑 `config.yaml`**。首次启动会自动生成最小配置，并在你设置管理员密码后直接引导到「服务商」页面添加服务商。配置只保存服务商、模型等业务数据；端口在 `.env`，密码由网页首次设置并哈希保存。手动配置服务商时的最小示例如下：

```yaml
providers:
  - id: openai
    credentials:
      api_key: "${OPENAI_API_KEY}"
    enabled_models: "all"
    priority: 100
```

- `priority` 越大越优先。例如两个服务商都能提供同一模型时，先使用优先级更高的；请求失败会继续降级到下一家。
- `enabled_models` 可以是 `"all"`，也可以只列出需要的模型。
- 凭据写 `${VAR}` 并在 `.env` 中提供，避免把密钥直接写进配置文件。
- 模型别名支持旧版单目标字符串，也支持多对一数组；推荐在服务商页面的「模型别名组」中可视化选择：
  ```yaml
  model_aliases:
    DeepSeek:
      - deepseek/deepseek-chat
      - openrouter/deepseek-chat
      - local/deepseek-r1
  ```
- 根目录的 [config.example.yaml](config.example.yaml) 只保留最小注释模板；服务商、模型、优先级与密钥推荐都在管理面板的「服务商」中配置。

## 接口

| 接口 | 说明 |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat Completions，支持流式与工具调用 |
| `POST /v1/responses` | OpenAI Responses API |
| `POST /v1/messages` | Anthropic Messages API |
| `GET /v1/models` | 合并后的模型列表，支持 OpenAI 与 Anthropic 响应格式 |
| `/p/<providerId>/v1/...` | 服务商专属入口，忽略统一入口的启用模型勾选，使用该服务商全部可用模型 |
| `/admin` | 管理面板 |

客户端认证支持 `Authorization: Bearer <网关密钥>` 与 `x-api-key: <网关密钥>`。

## 余额、套餐额度与禁用

余额与套餐面板位于 **服务商** 页面的紧凑卡片中，也可以点击页面右上方的「刷新余额」强制重新查询；总览页右侧同时在「服务商余额」列表中展示同一份额度数据的紧凑摘要。不同服务商并不存在统一的公开余额接口，本项目只接入有可用只读接口的查询，不伪造数字：

| 类型 | 已内置适配器 |
| --- | --- |
| 按量余额 | DeepSeek `/user/balance`、Moonshot 余额、Z.ai / Zhipu 账户余额、OpenRouter key / credits、StepFun `/v1/accounts`（中国站 / 国际站）、Novita AI 余额、PPIO 余额、DeepInfra `/v1/me`、小米 MiMo 账户余额、ModelScope 魔粒 / Magicubes、Vercel AI Gateway Credits、AIHubMix Key 剩余额度（实验性） |
| 套餐 / 订阅窗口 | OpenCode Go 用量接口、Command Code Credits / 5 小时 / 每周 / 每月、Anthropic OAuth usage、ChatGPT / Codex OAuth usage、GitHub Copilot（实验性内部接口）、GLM Coding Plan、Kimi For Coding、MiniMax Coding Plan、Xiaomi Token Plan |
| 自定义 JSON 映射 | 服务商卡片 →「配置查询」→「自定义 JSON 接口」，界面填写并实时测试；底层写入 `overrides.quota` 的 `generic` 映射 |
| 无法自动查询 | 普通 OpenAI API Key 不提供账户余额（组织成本需要 Admin Key 与组织权限）；普通 Anthropic API Key 不提供订阅窗口（仅 OAuth 可查）；Google Gemini、Groq、Mistral 等按云账单计费，没有统一余额 API。部分旧接口（如 SiliconFlow 国际站 `/v1/user/info`、302.AI `/dashboard/balance`）已经下线，因此未作为可用自动预设。面板会显示明确原因与本地统计 |

部分订阅接口属于官方 CLI 使用的只读接口或实验性接口，可能随官方更新变化；查询失败会保留上次成功快照。

Command Code 的额度接口只返回本月剩余 Credits，不直接返回月度总额。网关会根据订阅的 `planId` 匹配公开套餐的月度额度，并先用接口返回的 5 小时和每周上限校验套餐，再计算每月的已用额度、剩余额度与百分比；如果套餐未知或上限不匹配，则只展示接口明确返回的窗口，不会猜一个月度分母。

### 自定义查询配置

在 **服务商** 页面任意卡片底部点击 **「配置查询」**：

- **自动（内置预设）**：按服务商 ID 使用上表适配器；没有内置适配器时明确提示，而不是猜测接口。
- **自定义 JSON 接口**：适用于任意小型服务商、中转站或私有网关。无需先知道 YAML 字段，也不用修改推理 Key。
- **关闭查询**：不向上游发额度请求，但保留本地近 24 小时用量。

自定义模式支持：

| 配置项 | 说明 |
| --- | --- |
| 查询地址 | 完整 URL，可带查询参数；只支持 `http://` / `https://` |
| 请求方式与请求体 | `GET` / `POST` / `PUT` / `PATCH` / `DELETE`；非 GET 可填 JSON 请求体，自动发送 `Content-Type: application/json`，也可在 YAML 中覆盖 `content_type` |
| 凭据发送方式 | `Authorization: Bearer`、`x-api-key`、`Authorization: <原值>`、自定义请求头（名称可设，例如 `X-API-Key`，可加 `Token` 等前缀）、URL 查询参数（参数名可设，例如 `key`）或无鉴权 |
| 独立查询凭据 | 可选 `api_key`。留空复用该服务商保存的 API Key / OAuth 令牌；需要单独的管理 Key 时填写。界面和 `/admin/api/config-document` 会脱敏为 `__GATEWAY_SECRET_PRESERVED__`，保存时保留原值，在线测试时由后端还原使用 |
| 余额提取 | JSON 路径（点号逐层 + `[数字]` 数组下标，例如 `balance_infos[0].total_available`）、显示名称、固定币种或币种字段路径、可选套餐名称路径、数值换算倍率（显示值 = 原始值 × 倍率）、可选余额分项（例如现金余额 / 赠金余额 / 冻结金额） |
| 套餐窗口 | 可选多条：显示名称、已用数值路径、固定上限或上限路径、单位（百分比 / Credits / 次数 / USD / tokens / 计数）、重置时间路径、周期（5 小时滚动 / 每周 / 每月 / 今日 / 当前计费周期） |
| 测试与错误 | 「测试查询」使用当前未保存表单直接请求上游，不写配置、不写额度缓存；预览展示提取后的余额 / 窗口 / 分项，并可展开原始响应 JSON 来确认层级。错误响应中的密钥会脱敏，失败时已保存卡片仍保留上次成功快照 |

保存写入 `overrides.quota` 并立即热加载；配置变更后的首次查询会绕过旧的 SQLite 额度快照重新请求上游，只有刷新失败时才回退显示旧快照。原有高级 YAML 配置（`overrides.quota` / `quota` 的 `generic`、`adapter: none`、显式内置适配器名、额外 `headers` 等）保持兼容。通用映射示例：

```yaml
providers:
  - id: my-vendor
    custom: true
    base_url: https://api.my-vendor.example/v1
    protocol: openai
    models: [my-model]
    credentials:
      api_key: ${MY_VENDOR_KEY}
    overrides:
      quota:
        adapter: generic
        endpoint: https://api.my-vendor.example/account/balance
        method: GET
        auth: bearer
        balance:
          path: data.balance
          label: 账户余额
          currency_path: data.currency
          breakdown:
            充值余额: data.cash
            赠送余额: data.bonus
```

禁用服务商可在界面点击或写成 `disabled: true`，不会删除任何配置或历史额度快照。

## 开发与测试

```bash
npm run dev         # tsx watch 后端（管理面板需先 npm run build）
npm run typecheck   # 前后端 TypeScript 检查
npm test            # 构建前端并运行 Vitest
npm run test:e2e    # 构建产物端到端测试（本地 mock 上游）
```

当前测试包含 13 个测试文件、97 个用例，全部离线运行。测试覆盖协议转换、流式传输、路由降级、配置热加载、额度适配、统计、UI 工具函数、跨搜索结果批量选择模型、自动模型家族识别与分组、模型列表按最高服务商优先级排序与来源排序稳定性、首次启动自动生成文件、管理员密码哈希保存与验证、网关 API Key 在线修改与持久化、服务商专属接口忽略启用模型过滤、服务商禁用/启用的热加载路由隔离、最小请求连通性/延迟测试，以及模型别名组的解析、去重、优先级排序、失败降级与热加载；服务商目录测试覆盖 MiniMax 等 Anthropic 兼容服务商的默认端点归一化、旧缓存自动补全、已知服务商探测使用目录默认地址；额度测试额外覆盖新增的 8 个厂商预设、Command Code 套餐月度额度与剩余 Credits 反算每月窗口及套餐上限校验、自定义请求方式 / 请求体 / 认证头 / 查询参数 / 独立凭据 / 数值换算 / JSON 路径、未保存配置在线预览与原始响应、配置接口密钥脱敏与还原、保存后的即时刷新；客户端识别测试覆盖 DeepSeek Harness 与大量常见 AI 工具 UA、未知应用 UA 兜底、SDK 头优先级、真实请求日志记录与旧日志回填；浏览器验收覆盖首次设置密码、退出 / 重新登录、新菜单、模型测试入口、独立接入分区、自定义 Key、可视化别名组跨搜索多选、模型列表卡片网格与系列内优先级排序、模型卡片「复制 → 测试 → 对话测试」顺序与真实探测、搜索/筛选/折叠全部/展开全部、用量分析三列紧凑图表与接入地址多列专属接口卡片、服务商余额/套餐面板与禁用启用、服务商自定义额度查询弹窗全流程、客户端 UA 识别与旧日志回填、MiniMax 默认 API 地址展示与探测、下拉框搜索保留和外部关闭、ECharts 渲染、主题重绘、日历阈值与响应式布局。

## 项目结构

```text
src/
  gateway.ts, app.ts, server.ts     Fastify 网关与协议调度
  config/, catalog/, providers/     配置、models.dev 目录、服务商与路由
  protocols/                        协议转换、SSE 与用量归一化
  quota/, storage/, admin/          额度适配、SQLite 与管理员 API
admin/src/                          React 管理面板源码
docs/screenshots/                   README 截图
test/                               自动化测试与 mock 上游
scripts/e2e.mjs                     构建产物端到端测试
```

## 数据与隐私

- 日志只保存请求元数据、用量与延迟，**不保存提示词、回复正文、原始请求 / 响应体或上游密钥**。
- 客户端来源从 `User-Agent`、常见的 `x-*` 与追踪请求头解析；`Authorization`、`Cookie`、API Key、Token 等敏感头会被过滤。仅当 User-Agent 只是 `node`、`axios`、`python-requests` 等纯运行库时，才使用 Stainless / SDK 头作为兜底；旧日志中的通用 SDK 或「未知客户端」名称会在启动时依据已保存的 User-Agent 自动回填。
- 管理员密码只以加盐 `scrypt` 哈希保存在 `data/admin-auth.json`，不保存明文。忘记密码时停止网关、删除该文件后重启，即可重新在网页中设置。
- 网关 API Key 默认来自 `.env` 的 `GATEWAY_CLIENT_KEY`；在「服务商」或「接入地址」页面修改后会保存到 `data/client-keys.json` 并立即生效，旧 Key 立即失效。该文件保存的是客户端访问密钥明文，请像保护 `.env` 一样保护它。
- 网关自身是 HTTP 服务，公网部署时请放在 HTTPS 反向代理之后，并使用强随机密钥。
- **不要提交或分享 `.env`、真实 `config.yaml`、`data/` 或日志。** 它们已在 `.gitignore` 与 `.dockerignore` 中排除。

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交前请运行：

```bash
npm run typecheck
npm test
```

## 许可证

[MIT License](LICENSE) © 2026 N0tsLabs
