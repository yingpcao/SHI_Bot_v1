# Shi-v1 股票咨询

Shi 是基于 Pi Harness 的只读股票顾问。飞书、钉钉和本地终端共享同一套顾问提示词、12 个 WeStock 市场工具、场景路由和回复校验。现价和行情时点、公告与财报、机构共识、用户假设及情景推断分别标明口径。

## 安装与配置

需要 Node.js 24 或以上。股票咨询还需要配置 Pi 模型，并在本机安装和登录 WeStock CLI。已验证的 Pi CLI/SDK、飞书 SDK 和 WeStock 版本分别为 1.10.0、1.75.0 和 0.0.11。以下命令在项目根目录的 PowerShell 中运行。

```powershell
cd D:\AI-Harness\Shi-v1
npm ci
if (-not (Test-Path -LiteralPath config.json)) {
    Copy-Item config.example.json config.json
}
```

Pi 的模型配置与认证默认保存在项目的 `.pi-agent`。可用以下命令在独立目录完成 Pi 模型配置，或按所用提供商配置相应的 API 密钥环境变量。同时使用多个模型时，在 `config.json` 的 `pi.model` 中填 `provider/model`。`SHI_PI_DIR` 可用于指定本项目独立的 Pi 配置目录。

```powershell
node --import ./src/boot.mjs ./node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
```

在 Pi 交互界面用 `/login` 配置支持登录的提供商。自定义模型可在独立 Pi 目录的 `models.json` 配置。需要时在 `westock.executable` 填入 WeStock 可执行文件的绝对路径。完成配置后，运行 `npm run doctor` 检查 WeStock CLI、日历市场参数和 Pi 模型配置。

## 启动钉钉、飞书和 Pi CLI

钉钉和飞书可以分别在两个终端运行。启动前，在 `config.json` 配好相应平台的会话和用户白名单。两项都要匹配，机器人才会回复。应用凭据通过启动终端的环境变量提供。

### 钉钉

1. 在钉钉开放平台创建企业内部应用，添加机器人能力，将消息接收模式设为 **Stream 模式**，再发布到测试账号可用的范围。[钉钉机器人接收消息](https://open-dingtalk.github.io/developerpedia/docs/learn/bot/appbot/receive/)
2. 从测试消息回调中取 `conversationId` 和 `senderId`，分别填入 `config.json` 的 `dingtalk.allowed_chats` 和 `dingtalk.allowed_users`，再将 `dingtalk.enabled` 设为 `true`。首次取 ID 时，可用同一应用的凭据运行官方 Stream 示例，让回调输出这两个字段。给机器人发一条测试消息，取得 ID 后关闭示例。[钉钉 Node.js SDK 示例](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs#调试方法) · [钉钉 Stream 回调字段](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/)
3. 将应用的 Client ID 和 Client Secret 写入 `config.json` 的 `dingtalk.client_id` 和 `dingtalk.client_secret`。`config.json` 已在 `.gitignore` 中，不要提交或截图。在 PowerShell 中运行下方脚本，凭据齐全时直接启动；`config.json` 未填 Secret 时，脚本才会在隐藏输入提示处索要，回车取消。直接运行也支持临时输入，退出时清理临时变量。保持窗口打开，按 Ctrl+C 停止。电脑重启后需要重新启动服务。

```powershell
.\scripts\start-dingtalk.ps1

powershell -NoProfile -ExecutionPolicy Bypass -File ./scripts/start-dingtalk.ps1
```

Client ID / Secret 也可以用环境变量 `SHI_DINGTALK_CLIENT_ID` / `SHI_DINGTALK_CLIENT_SECRET` 提供；同名两项同时存在时以 `config.json` 为准，值不一致会直接报错。启动环境已有凭据时，可直接运行 `npm run bot -- dingtalk`。在另一个终端运行 `npm run bot -- dingtalk status`，确认 `running` 为 `true` 且 `connection` 为 `connected`。电脑重启后，状态文件可能还保留着上次的连接记录。

发送「菜单」、`/menu` 或「咨询菜单」，选择问题并填写股票名称或代码。私聊可点「再问这只」继续。TP001 已切换到 V5，重新发送 `/menu` 即可获取新版卡片。

[V5 离线交互预览](docs/shi-card-preview.html)可切换设计版和钉钉窄屏模拟。首页「为什么涨跌」下可选「看今天」或「看近期」，后者默认复盘近 5 个交易日。「看懂公司」关注盈利和估值，「买卖怎么选」分别讨论入场条件和持有理由。点「挑战我的判断」可检验自己的假设。补仓、卖出、行情、分红、日程和 ETF 收在「更多问题」里。

其他应用接入时需发布对应模板，在 `config.json` 的 `dingtalk.card_template_id` 填入新模板 ID，并运行配套服务。详见[钉钉咨询卡片部署](docs/dingtalk-cards.md)。卡片未配置或投放失败时会返回文字菜单。

钉钉接收文字并回复 Markdown。私聊沿用本账号、本会话内的近期上下文，群聊请在每条问题中写清标的。用 `/consult <问题>` 进入深度分析。超出临时回复的时间预算时需重发问题。[钉钉机器人回复机制](https://open-dingtalk.github.io/developerpedia/docs/learn/bot/appbot/reply/)

### 等待答复

在钉钉和飞书提交卡片后，可以先离开聊天窗口。Shi 会在原卡片上显示排队、查询与核对进度，并把答复发回当前会话。等到平台确认整条答复发出，卡片才会显示「已回复」。私聊中途点「再问这只」可以继续提问，上一条的答复仍会送到。

直接发文字也有进度提示。通常两秒内能答完的问题不会多发卡片，较慢的问题只用一张进度卡。钉钉需要已配置模板且能识别企业内成员。卡片刷新失败时，正文仍会照常尝试发送。

### 飞书

1. 创建飞书自建应用并启用机器人，配置通过长连接接收 `im.message.receive_v1`。启用私聊消息、群聊 @ 消息、发送与回复消息、更新消息卡片，以及读取会话消息资源所需的权限，再发布到测试账号可用的范围。[飞书接收消息事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive)
2. 从测试事件中取 `message.chat_id`（`oc_…`）和 `sender.sender_id.open_id`（`ou_…`），分别填入 `config.json` 的 `feishu.allowed_chats` 和 `feishu.allowed_users`，再将 `feishu.enabled` 设为 `true`。首次取 ID 时，可用同一应用的凭据运行官方 SDK 的长连接示例，让事件处理器输出这两个字段，取得 ID 后关闭示例。飞书国际版将 `feishu.domain` 设为 `lark`。[飞书 Node.js SDK 示例](https://github.com/larksuite/node-sdk/blob/main/README.zh.md#使用长链模式处理事件)
3. 在服务终端设置应用的 App ID 和 App Secret，再启动。

```powershell
$env:SHI_FEISHU_APP_ID = "<应用 App ID>"
$env:SHI_FEISHU_APP_SECRET = "<应用 App Secret>"
npm run bot -- feishu
```

在另一个终端运行 `npm run bot -- feishu status` 查看连接状态。在飞书中用 `/help` 查看用法。

如要使用 `/menu` 或 `咨询菜单` 的互动表单，在「事件与回调 → 回调配置」选择长连接，并添加新版「卡片回传交互」`card.action.trigger`，然后发布应用版本。卡片由 Shi 直接生成。[飞书卡片回传交互](https://open.feishu.cn/document/feishu-cards/card-callback-communication)

普通决策咨询走速览模板。发送 `/consult <问题>` 使用深度模板。私聊可承接同用户近期回复，群聊可引用自己的机器人回复追问。支持富文本、单轮至多三张图片和两份 UTF-8 Markdown 资料。图片理解取决于配置的 Pi 模型。会话引用和咨询笔记保存在 `state`，文件按聊天、用户和标的隔离。服务和 SDK 日志保存在 `logs`，单轮咨询日志保存在 `_workspace`。

### 验证和停止机器人

状态命令显示 `running: true` 和 `connection: "connected"` 后，用白名单账号在已授权的私聊里发送 `/health`，或在已授权的群里 @ 机器人并发送 `/health`。收到回复即验证了收发。连接失败时查看 `logs/dingtalk-sdk.log` 或 `logs/feishu-sdk.log`。已连接却收不到回复时，核对应用可用范围、会话和用户白名单，以及群聊中是否 @ 了机器人。

在各自的服务终端按 `Ctrl+C` 停止机器人。修改 `config.json` 或环境变量后，重启对应服务。

### Pi CLI

完成上面的 Pi 模型和 WeStock 配置后，启动 Shi 专用终端。

```powershell
npm run shi
```

进入 Pi 后可以直接输入「查 hk00700 的最近报价」，再接着问「如果只持有三个月呢」。用 `/consult <问题>` 做深度分析。一次提交的多行文字会作为同一条问题。咨询时可按 Esc 或输入 `/cancel` 取消当前回合。用 `/new` 开始独立会话，用 `/resume` 打开已有会话。

咨询时状态栏显示当前阶段和已等待时间。答复通过校验后会直接交付。

终端历史保存在 `state/sessions/terminal`。终端扩展从当前分支读取最近一次可承接的答复和标的，当前行情每轮重新取证。`shi/consultation` 是终端专用的进程内转接。钉钉和飞书经共享 IM 处理器直接调用 `consult()`。需要模型时，由内层 Pi SDK 使用 `config.json` 或 Pi 配置中的真实模型。

在项目目录也可以直接运行 `.\node_modules\.bin\pi.cmd`。如果 Pi 提示是否信任项目，允许加载项目扩展即可使用 `/consult <问题>`，该命令会把当前会话切到 `shi/consultation`，之后可以直接输入追问。该入口使用 Pi 当前的会话目录。要打开 Shi 专用终端及其历史，使用 `npm run shi`。

单次调用和回归检查可直接在终端执行。

```powershell
npm run consult -- "查 sh600519 的最近报价"
npm run consult -- "/consult hk00700 买卖时机与估值预期差"
npm run check
```

## 维护顾问

[项目架构设计与双层 Pi 评估](docs/design.md)说明各入口的实际路径、版本边界和回归结果。终端、单次命令、钉钉和飞书共用 [`consult()`](src/agent/consult.ts)，先核对请求并尝试程序直答，需要模型时才创建内层 Pi 会话。[.pi/SYSTEM.md](.pi/SYSTEM.md) 维护模型的顾问身份、取证与提交规则。[回复模板](prompts/reply/) 每轮重新读取，改动保存后下一轮生效。检查配置可运行 `npm run doctor`。

| 需要调整的内容 | 对应文件 |
| --- | --- |
| 语气、用词和证据表达 | [style.md](prompts/reply/style.md) |
| 直查行情与概念解释 | [direct.md](prompts/reply/direct.md) |
| D · 盘面解读，当天转折和近期相对表现 | [movement.md](prompts/reply/movement.md) |
| 普通买卖咨询的一屏速览 | [brief.md](prompts/reply/brief.md) |
| `/consult` 或明确要求详细分析的决策问题 | [deep.md](prompts/reply/deep.md) |
| 围绕上轮同一标的继续追问 | [followup.md](prompts/reply/followup.md) |
| 默认模式、篇幅、栏目标题、判断标记和证据展示 | [profiles.json](prompts/reply/profiles.json) |

普通咨询把关键数据放在判断旁边。需要逐条核对时，可以在问题后加「列出全部依据」。[回复模块说明](docs/reply.md) 包含配置示例、数字引用规则和德业股份、大族激光、广合科技的固定回归方法。单纯解释股价涨跌时，程序直答和内层 Pi 计划共用[盘面对照逻辑](src/agent/movement.ts)，按相同时点对照个股与基准，核对消息先后。另问买卖时保留决策模板，并在有可靠分时数据时附上盘面摘要。

[深度决策与跨轮复核](docs/decision.md)支持投资假设验证、年报差额、兑现预案和情景测算。在同一私聊中可以追问「与上次判断相比有什么变化」或「查看上次依据」。可用「查看上次概率依据」回溯更早的经营事件判断。

Pi 工具从 [`extension.ts`](src/agent/extension.ts) 注册。场景批量查询和模型直调共用 [WeStock 工具定义](src/agent/market/tools.ts)及[执行入口](src/agent/market/reader.ts)。场景查询组合、批量和依赖顺序在 [`routes.ts`](src/agent/routes.ts) 维护。咨询宿主先[核对本轮标的](src/agent/subject.ts)，显式换股隔离上轮资料。单股主营、行业热度及概念归属可由[行业工具](src/agent/sector.ts)直接答复。跨股切换和异常分支见[六轮永久回归](test/tbea-haili.test.ts)。催化窗口使用北京时间定位自然日，再按沪深京、港股或美股的交易所日历核对开休市。用户要求严格回到过去判断时，独立模式会报告冻结证据缺口。

### 已发布估值基线

[Google Drive 基准报告实现流程](docs/baseline-drive.md)记录内层 Pi 的触发条件、Python 调用接口、版本选择和缺失报告的处理方式。

终端、钉钉、飞书和单次命令共用[基线读取器](src/agent/baseline-drive.ts)。在本机已有 `scripts/token.json` 且 Python 依赖齐全时，直接提问「雷赛智能现在贵不贵」即可。内层 Pi 核定证券和场景后，按需从 Google Drive 读取沪深京 A 股的基准 JSON。纯查价、单纯走势、指定日行情、严格冻结判断和回看已保存的依据跳过下载。完整路径见[钉钉调用时序图 §2.4](docs/dingtalk-call-sequence.md)。

- 云盘目录的直接子文件沿用 `VALUATION_BASELINE-雷赛智能-002979.SZ-2026-12-16.json` 格式。按完整代码与交易所匹配，只下载需要的 JSON。按估值日从新到旧核验，要求 `date ≤ imported ≤ 本轮日期`。每份上限 1 MiB。
- 手工报告仍放在 `stocks/002979.SZ/`，自动缓存写入 `stocks/002979.SZ/drive/`。同一估值日优先采用有效手工版，自动缓存可随云端同日修订更新。每轮重新读取本地文件，网络故障时继续使用可用版本。云盘删除文件或停用在线读取后，已缓存的报告仍可离线使用。
- `gaps` 可包含文字或带 `item` 的对象。后者只摘取缺口名称，保留原文摘录和完整报告在本地。没有可用基线时，系统继续查询公开资料。
- 引用的基线按报告标注版本、发布日期和证据截止日。估值区间显示对应情景，触发条件显示可用的核验类型与窗口。WeStock 资料沿用原始时点，完整依据模式按基线和行情分组。

#### 首次连接 Google Drive

管理员将 OAuth 桌面客户端凭据保存到 `scripts/credentials.json`，在项目根目录运行下列命令。已有有效授权的机器可跳过。报告摘要会供所有已获准使用本顾问的会话引用，请将可共享的报告放在指定目录。

```powershell
python -m pip install google-api-python-client google-auth-httplib2 google-auth-oauthlib
python scripts/download_valuation_reports.py --list
npm run doctor
```

[`--list`](scripts/download_valuation_reports.py) 在首次运行时通过浏览器完成只读授权，保存 `scripts/token.json`。咨询进程只复用或刷新已有令牌，无法刷新时回退到本地。需要重新授权时，先把失效的令牌移出项目，再手动运行 `--list`。令牌、凭据、手工下载目录和 `stocks/` 均已被 Git 忽略。

可选设置见 [config.example.json](config.example.json)。在 `config.json` 中设置 `baseline.drive` 为 `false` 可关闭联网，`baseline.python` 可指定 Python 可执行文件路径。`baseline.folder_id` 优先于环境变量 `GDRIVE_FOLDER_ID`，两者均未设置时沿用脚本原目录。修改配置后重启对应进程。

各进程默认缓存云盘目录索引 10 分钟，可通过 `baseline.refresh_minutes` 调整，设为 `0` 时每次重新检查。单次命令每次都会启动新进程。可在单轮 `audit.jsonl` 中查看 `baseline_read` 的来源、状态与耗时，含义见[排障说明](docs/dingtalk-call-sequence.md#41-怎样读懂一次交付)。

[架构文档的维护索引](docs/design.md#maintenance)按改动范围列出源码和回归用例。

检查覆盖 TypeScript 类型、Pi 终端多轮和恢复、云盘读取与回退、WeStock CLI 模拟场景、回复校验，以及飞书和钉钉的模拟收发。安装 Google Drive 的 Python 依赖后，可用 `python -B -m unittest discover -s test -p "test_*.py"` 离线验证下载脚本。真实模型需配置本地 Pi 鉴权，真实 IM 收发使用各自的应用配置和白名单。

## 按轮排查

飞书、钉钉、Pi 终端、单次命令和直接调用 `consult()` 都会写入单轮记录。进行中的轮次位于 `_workspace/runs/<run-id>`，结束后整目录移入 `_workspace/archive/<run-id>`。按时间找最近的归档，先看 `summary.json` 的来源、总耗时、咨询状态和送达状态，再看 `audit.jsonl` 的排队、模型重试、工具运行和发送时间。IM 轮次可用原消息 ID 的 SHA-256 十六进制值对应 `messageHash`。

咨询状态和送达状态各自记录。例如 `answered` 配 `partial` 表示已生成校验通过的答复，但平台只确认发送了一部分。`timeout` 配 `delivered` 表示咨询到达时间上限，用户已收到兜底回复。单轮日志仅保存结构化排障元数据，包括附件数量、工具名和错误分类。会话上下文仍以 `state/sessions` 为准。

按需运行 `npm run logs:gc`。它将超过 24 小时且原进程已退出的残留轮次移入归档，并将未完成者标为 `interrupted`。同时清理完成时间已超过 30 天的单轮归档。可以设置 `SHI_WORKSPACE_DIR` 指定日志目录，默认使用项目根目录的 `_workspace`。归档与清理使用同一个目录设置。
