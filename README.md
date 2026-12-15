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
3. 将应用的 Client ID 写入 `config.json` 的 `dingtalk.client_id`。在 PowerShell 中运行下方脚本，在隐藏输入提示处填写 Client Secret。直接回车可取消。脚本只将输入传给本次服务的运行环境，退出时清理临时变量。保持窗口打开，按 Ctrl+C 停止。电脑重启后需要重新启动服务。

```powershell
.\scripts\start-dingtalk.ps1
```

如果启动环境已有 `SHI_DINGTALK_CLIENT_SECRET`，也可直接运行 `npm run bot -- dingtalk`。在另一个终端运行 `npm run bot -- dingtalk status`，确认 `running` 为 `true` 且 `connection` 为 `connected`。电脑重启后，状态文件可能还保留着上次的连接记录。

发送「菜单」、`/menu` 或「咨询菜单」，在「股价涨跌」「买入与持有」「选股与跟踪」中点一个问题，只填名称或代码即可。私聊提交后可点「再问这只」，再选问题即提交。可打开[离线交互预览](docs/shi-card-preview.html)体验整个流程。钉钉互动卡片需要先为机器人应用发布一个高级版模板，并在 `config.json` 的 `dingtalk.card_template_id` 填入模板 ID。配置步骤和点验流程见 [钉钉咨询卡片部署](docs/dingtalk-cards.md)。卡片未配置或投放失败时会返回文字菜单。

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

终端历史保存在 `state/sessions/terminal`。同一会话会带上最近一次校验通过的答复和已确认标的，每道问题重新取证。界面中的 `shi/consultation` 是本地转接，真实咨询模型沿用 `config.json` 或 Pi 模型配置。飞书和钉钉也使用相同的咨询入口。

在项目目录也可以直接运行 `.\node_modules\.bin\pi.cmd`。如果 Pi 提示是否信任项目，允许加载项目扩展即可使用 `/consult <问题>`，该命令会把当前会话切到 `shi/consultation`，之后可以直接输入追问。该入口使用 Pi 当前的会话目录。要打开 Shi 专用终端及其历史，使用 `npm run shi`。

单次调用和回归检查可直接在终端执行。

```powershell
npm run consult -- "查 sh600519 的最近报价"
npm run consult -- "/consult hk00700 买卖时机与估值预期差"
npm run check
```

## 维护顾问

飞书、钉钉和终端通过 [`consult.ts`](src/agent/consult.ts) 启动同一个 Pi 咨询流程，显式读取 [`.pi/SYSTEM.md`](.pi/SYSTEM.md)。顾问身份、操盘规范、A/B 模板和概率纪律集中在这里。每轮新建咨询会话时重新读取文件，修改保存后会应用到下一轮。

Pi 工具从 [`extension.ts`](src/agent/extension.ts) 注册。场景批量查询和模型直调共用 [WeStock 工具定义](src/agent/market/tools.ts)及[执行入口](src/agent/market/reader.ts)。场景查询组合、批量和依赖顺序在 [`routes.ts`](src/agent/routes.ts) 维护。未知代码先查搜索结果，随后按计划并行查询独立证据。催化窗口使用北京时间定位自然日，再按沪深京、港股或美股的交易所日历核对开休市。用户要求严格回到过去判断时，独立模式会报告冻结证据缺口。

项目的咨询工具限于行情和资料读取、财务复算及会话笔记。[`evidence.ts`](src/agent/evidence.ts) 定义可注入的 `PublishedBaselineReader`。部署默认只使用 WeStock 和用户资料。将来接入时，由实现方提供有权共享的已发布摘要，返回证券代码、基线版本、发布日期和证据截止日。顾问入口逐项核验这些字段后才将摘要作为独立的证据来源。

[设计文档](docs/design.md)记录模块边界、单轮调用和回归验证方式。

检查覆盖 TypeScript 类型、Pi 终端多轮和恢复、WeStock CLI 模拟场景、回复校验，以及飞书和钉钉的模拟收发。真实模型需配置本地 Pi 鉴权，真实 IM 收发使用各自的应用配置和白名单。

## 按轮排查

飞书、钉钉、Pi 终端、单次命令和直接调用 `consult()` 都会写入单轮记录。进行中的轮次位于 `_workspace/runs/<run-id>`，结束后整目录移入 `_workspace/archive/<run-id>`。按时间找最近的归档，先看 `summary.json` 的来源、总耗时、咨询状态和送达状态，再看 `audit.jsonl` 的排队、模型重试、工具运行和发送时间。IM 轮次可用原消息 ID 的 SHA-256 十六进制值对应 `messageHash`。

咨询状态和送达状态各自记录。例如 `answered` 配 `partial` 表示已生成校验通过的答复，但平台只确认发送了一部分。`timeout` 配 `delivered` 表示咨询到达时间上限，用户已收到兜底回复。单轮日志仅保存结构化排障元数据，包括附件数量、工具名和错误分类。会话上下文仍以 `state/sessions` 为准。

按需运行 `npm run logs:gc`。它将超过 24 小时且原进程已退出的残留轮次移入归档，并将未完成者标为 `interrupted`。同时清理完成时间已超过 30 天的单轮归档。可以设置 `SHI_WORKSPACE_DIR` 指定日志目录，默认使用项目根目录的 `_workspace`。归档与清理使用同一个目录设置。
