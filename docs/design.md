# Shi 设计文档

Shi-v1 用 Pi SDK 加载 `.pi/SYSTEM.md`，并通过 Pi 原生扩展注册工具。顾问行为由提示词定义，Pi 运行模型与工具调用循环，TypeScript 负责工具能力、数据约束和交付条件。本文记录目录重构后的结构、关键决策与回归验证方式。

## 1. 当前架构

```mermaid
flowchart TD
    CLI[终端 npm run consult] --> A[consult.ts · 单轮咨询与 Pi 会话]
    T[Pi 交互终端 npm run shi] --> P[Shi 终端扩展]
    P --> A
    F[飞书适配器] --> I[共享 IM 处理器]
    K[钉钉适配器] --> I
    I --> A
    S[.pi/SYSTEM.md · 顾问规范] --> A
    A --> E[extension.ts · 12 个 WeStock 工具和 4 个咨询工具]
    E -->|直接查询| M[market/reader.ts · 共享查询入口]
    E -->|tunmeng_plan| R[routes.ts · 场景取证]
    R --> M
    M --> W[market/tools.ts · 参数与查询定义]
    W --> X[WeStock CLI]
    E -->|tunmeng_submit| D[delivery.ts · 校验回复]
    D --> A
    A -->|通过校验的答复| O[由原入口交付]
```

| 位置 | 当前职责 |
| --- | --- |
| [`.pi/SYSTEM.md`](../.pi/SYSTEM.md) | 顾问身份、场景选择、证据纪律、速览 A 与深度 B、概率规范、工具使用顺序。每轮咨询由宿主重新读取。 |
| [`consult.ts`](../src/agent/consult.ts) | 终端和共享 IM 处理器共同调用 `consult()`。Pi 模型运行时在进程内复用，咨询会话和扩展状态每轮新建。第一次提交结束当前模型循环。如果校验失败或未提交，宿主在原有总预算内最多发起一次补修，之后交付保留的有效内容或说明缺口。 |
| [`shi-cli.ts`](../.pi/extensions/shi-cli.ts) | Pi 终端扩展将 `shi/consultation` 会话转接给 `consult()`，以 Pi 的原生问答条目显示结果，另存已核验答复与标的供追问。终端取消信号会传入咨询回合。 |
| [`extension.ts`](../src/agent/extension.ts) / [`routes.ts`](../src/agent/routes.ts) | 在一个扩展工厂内用 `pi.registerTool()` 注册能力。扩展维护本轮计划、证据、算式、笔记草稿与提交结果。路由根据场景、标的、基准和时间参数编排查询。 |
| [`market/tools.ts`](../src/agent/market/tools.ts) / [`market/reader.ts`](../src/agent/market/reader.ts) | 前者定义 TypeBox 参数、代码归一化、CLI 查询与回传格式。后者供模型直调与场景批量共用，统一控制查询权限、缓存、限流、重试资格和证据收集。 |
| [`structured-reply.ts`](../src/agent/structured-reply.ts) / [`delivery.ts`](../src/agent/delivery.ts) / [`notes.ts`](../src/agent/notes.ts) | 将本轮取得的市场表格编号，按行和字段校验引用。在有证据的定性判断之外，由程序渲染已核实的事实、数据缺口和合规声明。通用解释保留文字校验。咨询笔记由调用方在完整答复交付后触发保存。 |
| [`im/handler.ts`](../src/im/handler.ts) / [`im/service.ts`](../src/im/service.ts) | 共享处理器负责白名单、命令、排队、前文和交付后持久化。服务模块管理各平台的长连接子进程、状态、进程锁和重启。 |
| [`飞书适配器`](../src/adapters/feishu/index.ts) / [`钉钉适配器`](../src/adapters/dingtalk/index.ts) | 各自处理平台事件、互动卡片和回复格式。飞书支持附件和引用回复。钉钉通过 Stream 接收文本与卡片回调，使用有时效的会话 Webhook 回复 Markdown。 |
| [`progress.ts`](../src/im/progress.ts) | 两个平台共用排队、取证和送达反馈。只读取咨询事件的阶段和可用资料类别，不转发模型输出或查询参数。更新卡片使用提交时的版本，成功回复后即可处理下一条咨询，无需等待最后一次卡片更新。 |
| [`intake.ts`](../src/agent/intake.ts) / [`intake-cards.ts`](../src/im/intake-cards.ts) | 共用分类、表单字段和交互状态。卡片绑定原发起人与会话，过期后拒绝提交，重复回调只还原当前卡片状态。 |

项目锁定 Pi CLI/SDK 与 `pi-ai` 版本 `1.10.0`。Shi 使用 `systemPromptOverride` 加载项目系统提示词，通过 `extensionFactories` 注入单轮扩展，并以 `noTools: "builtin"` 和 `SHI_TOOL_NAMES` 限定能力。宿主关闭上下文文件、附加系统提示词、技能、提示词模板和外部扩展的发现或追加。Pi 原生支持项目 `.pi/SYSTEM.md` 和目录级 `AGENTS.md`，这里由宿主显式决定咨询会话加载的内容。普通 Pi CLI 的项目自动发现适用于交互工作区，Shi 的飞书和终端共享受控的 SDK 会话。[项目依赖](../package.json) · [Pi 配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/configuration.md) · [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) · [Pi 扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)

## 2. 重构决策

重构保留显式 SDK 宿主和原生扩展，并按 Shi 的用途安置原有模块。旧 `advisor.ts` 和 `host.ts` 都服务单轮咨询，`employee/` 混放咨询笔记、数字校验和 WeStock 查询错误，`core/` 混放跨入口基础设施、行情专用辅助函数和飞书分段逻辑。

| 调整 | 实现 |
| --- | --- |
| 合并 `advisor.ts` 与 `host.ts` 为 `agent/consult.ts` | 集中维护模型配置、提示词读取、会话创建、超时、补交与释放。终端、飞书和评测统一使用 `consult()`，`doctor` 仍可通过 `configuredModel()` 检查模型配置。保留当前 Pi SDK 会话构造方式。 |
| 将 `employee/` 归入实际使用方 | `consultation-record.ts` 迁到 `agent/notes.ts`，仍保留交付后提交及按会话和标的隔离。数字解析和复算归入 `agent/numbers.ts`，独立于 `delivery.ts` 的提交校验。将证据接口和可注入的基线接口合到 `agent/evidence.ts`。查询错误定义归入 WeStock CLI 模块。 |
| 归拢市场查询实现 | 将 `market.ts`、`westock-tools.ts`、`core/westock.ts` 归到 `agent/market/`，分别承担读取、工具定义和 CLI 适配。将 `MarketCall` 放到共享读取接口旁，场景路由依赖查询模块。将只有工具定义使用的代码转换和参数预处理移入工具定义，将工具与估值路由共用的表格解析归入 `market/table.ts`。 |
| 抽取共享 IM 流程 | 将飞书和钉钉共用的入站策略、咨询和进程管理归入 `im/`，各适配器负责平台通信。飞书默认命令继续用 `npm run bot`，钉钉通过 `npm run bot -- dingtalk` 独立启动。 |
| 清理已失去调用方的旧逻辑 | 移除旧交付过滤函数和两段未使用的提示词常量。数字模块继续提供 `reviewReplyNumbers` 和 `calculateGroundedExpression`。 |

`core/` 存放跨模块使用的运行基础设施。

```text
.pi/SYSTEM.md
src/
  boot.mjs
  main.ts
  agent/
    consult.ts       Pi 会话与单轮调用入口
    extension.ts     唯一的 Pi 工具注册入口与单轮状态
    routes.ts        场景、批量、市场适用范围和查询依赖
    delivery.ts      提交校验与回复渲染
    numbers.ts       数值溯源与复算
    notes.ts         咨询笔记
    evidence.ts      证据与可选基线接口
    market/
      tools.ts       12 个 WeStock 工具的参数和实现
      reader.ts      共享读取、缓存、限流和证据收集
      cli.ts         CLI 调用和错误分类
      table.ts       查询与估值共用的表格解析
  im/                共享消息处理、分段和长连接进程管理
  adapters/feishu/   飞书 SDK、消息、附件和进度
  adapters/dingtalk/ 钉钉 Stream 入站与会话回复
  core/              配置、存储和子进程调用
```

`extension.ts` 保留一个明确的注册入口。向 `.pi/extensions/` 迁移会把当前按请求注入的会话范围、已验证标的、笔记草稿和交付结果改成自动发现扩展中的会话状态管理，还需要重新限定 CLI 的默认能力。当前两个入口通过同一个工厂获得原生工具，这项改动对减少重复没有直接收益。12 个长定义集中在 `market/tools.ts` 便于核对 schema 与执行逻辑，只有后续确实存在独立维护需求时才考虑按行情、财务等业务域拆分。

## 3. 提示词、Pi 与 TypeScript 的职责

| 维护位置 | 可以决定的内容 |
| --- | --- |
| `.pi/SYSTEM.md` | 顾问如何理解用户意图、选择场景、询问关键问题、解释证据、表达不确定性和组织 A/B 回复。`AGENTS.md` 如有需要，用于仓库维护约定。 |
| Pi 原生会话与扩展 | 运行模型和工具调用循环，向模型暴露工具说明与参数结构，管理会话生命周期。工具调用天然带有会话上下文，飞书与终端共用注册方式。 |
| `extension.ts`、`routes.ts`、`market/` | 用代码执行标的、时间和工具权限边界，维护查询组合、参数、批量与能力限制。路由表由 `routes.ts` 唯一维护。工具兼容性和错误处理由市场层维护。 |
| `delivery.ts`、`numbers.ts`、`notes.ts` | 校验概率的提交结构及证据摘录、数值来源、复算引用和笔记归属。回复质量还取决于模型能否正确解释证据。 |

提示词把前置流程统一为“未知标的先搜索 → 提交场景和时间 → 按需补查 → 提交答复”。直通类提交 `direct` 计划后按需查询。已发布基线由顾问宿主按需注入。模板中的概率通过 `{{概率}}` 引用通过校验的结构化提交。场景意图和核验要点由提示词维护，市场覆盖、参数与并发以工具和路由实现为准。[当前提示词](../.pi/SYSTEM.md) · [当前扩展](../src/agent/extension.ts)

## 4. 单轮调用和取证

在 IM 发送 `/menu` 时，适配器生成问题卡片，选择问题和表单校验在本地完成。「现在能买吗」和「还要拿着吗」共用 timing 取证，传入各自的关注点。私聊提交后可点击「再问这只」，按卡片保存的名称或代码发起新问题，不继承补充说明。群聊不展示这一按钮。每次提交以卡片 ID 和版本号区分，过期时间不顺延。有效提交把类型、标的和可选问题作为结构化信息传给共享咨询入口，开启一个新咨询。标的继续经过原有核验逻辑，决策计划缺少场景时可采用卡片场景，明确的数据查询仍沿用直通流程。模型只在成功提交后启动，答复通过原会话发送并按现有规则写入上下文。

扩展暴露 12 个结构化市场查询和 4 个咨询工具。`tunmeng_plan` 核定场景与时点，`tunmeng_calculate` 复算，`tunmeng_consultation_notes` 读写本轮标的笔记，`tunmeng_submit` 校验并交付。工具名称与参数以 [市场工具目录](../src/agent/market/tools.ts) 和 [扩展注册](../src/agent/extension.ts) 为准。

1. 终端或共享 IM 处理器构造 `ConsultRequest`。消息时间转为北京时间自然日供模型解释相对日期。IM 白名单要求聊天与用户同时匹配。飞书的图片和 Markdown 附件及会话前文作为资料传入。只有当前用户正文承载当轮请求。
2. 模型先核定未知证券或基准，再调用 `tunmeng_plan`。纯查价、解释、重述等用 `direct`，可提交空场景并按需查询。投资决策用 `decision`，需提交已核定标的及至少一个场景。计划最多包含 20 个标的与 4 个基准，取证根据各工具限额进一步分批。
3. 计划对市场取证分批并行。模型补查也经过同一个 `market.read()`。同轮同参数复用查询结果，允许重试的错误可在再次请求时重试一次。读取器限制每个进程同时执行 6 个工具查询单元。单个工具可以拆出多个 CLI 子查询，工具并发数和 CLI 进程数口径有别。部分查询失败时仍回传其他证据和明确缺口。
4. 模型依据实际返回分析。报价使用数据自己的时点与币种，公告、机构预期、用户假设与独立基线各自注明来源。`PublishedBaselineReader` 由调用方可选注入，当前两个入口默认没有实现。扩展对返回项核对代码、版本、可分享摘要及日期顺序，接受 `evidenceThrough ≤ publishedOn ≤ 本轮日期` 的记录。该接口当前用于决策计划，严格冻结模式会在读取前直接交付缺口。
5. 市场咨询用 `tunmeng_submit.structured` 提交事实、分析和证据缺口。事实选择本轮证据行和原字段，程序核对证券、日期和币种并渲染原值。分析的证据引用须逐项可用，判断与事实分开显示。该结构化路径暂时只渲染来源字段和定性判断。补修仍无法核实的内容省略，日志记录校验类别和是否交付阶段结果。
6. 终端输出已提交的回复后提交笔记。IM 在适配器确认全部正文分段发送成功后保存笔记和前文，有平台消息 ID 时一起记录。旧回复和笔记可以解释语境，当前价格和其他更新判断使用本轮证据。

六个场景可以组合。下表记录当前自动取证的主要内容，具体参数以 [`routes.ts`](../src/agent/routes.ts) 为准。

| 意图 | 场景 | 主要查询 |
| --- | --- | --- |
| 买卖时机 | `timing` | 标的与同市场基准的日 K、技术指标，按市场取资金流、筹码或卖空。 |
| 估值与预期差 | `valuation` | 财报、档案、机构预期。A 股板块证据先查档案，必要时搜索行业，核定板块后再查估值与预测。 |
| 大跌与排雷 | `drawdown` | 公告、新闻、日 K，A 股补风险项和大盘截面。 |
| 长投与收息 | `income` | 分红、现金流、适用市场的回购，A 股补期限利差与溢价指标。 |
| 催化窗口 | `catalyst` | 预约披露、投资日历与交易日历。任何请求传入 `window` 时也会按市场查询交易日历。 |
| ETF 择时与配置 | `etf` | 日 K，沪深标的补 ETF 概览、持仓、产品资料。 |

时间模式为 `current`、`historical_quote`、`frozen` 和 `hindsight`。`historical_quote` 把可补查的数据限制在指定日的报价和交易日历。`frozen` 直接报告指定日期的冻结证据缺口。`hindsight` 由用户明确要求，输出标明含后见信息，分析中应给出后续证据的实际时点。交易日历按 `hs`、`hk`、`us` 分开查询。输入使用北京时间自然日，输出同时说明对应交易所日期。在跨午夜场景，仍需要对照交易所日期与实际时段。

## 5. IM 会话和交付

同一平台、机器人账号、聊天和发送人串行处理，新会话用这四项生成存储键，笔记再按证券代码细分。升级前的飞书键只包含聊天和发送人。首次通过白名单的飞书应用会将自己的账号写入 `state/sessions/feishu/legacy-account.json`，继续读写这些旧键。其他账号走独立的四项存储键。私聊读取 48 小时内的本会话前文。群聊只在平台提供引用 ID、且该 ID 匹配当前发送人会话中的已交付消息时续接。

钉钉在验证并排入当前进程的队列后立即确认 Stream 回调。回调重投按会话与消息 ID 去重。回复使用回调提供的有效会话 Webhook，URL 由适配器处理。咨询预算包含排队占用，并在 Webhook 到期前预留发送时间。钉钉首版只接收文字，发送 Markdown，没有引用 ID 的回复可用于私聊续接。回调确认和去重使用进程内状态。[钉钉 Stream 回调协议](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/) · [钉钉机器人回复机制](https://open-dingtalk.github.io/developerpedia/docs/learn/bot/appbot/reply/)

## 6. 单轮日志

[`consult-runs.ts`](../src/core/consult-runs.ts) 采用每轮独立目录和结案归档。IM 在通过白名单且进入咨询队列时建档，完成发送后归档。终端在 Pi 确认本地回合结束或取消时归档，单次命令在输出后归档。直接调用 `consult()` 以计算结果结束，送达状态为 `not_attempted`。

`summary.json` 以原子替换写入最终状态，随后用同一工作区内的目录重命名发布归档。`audit.jsonl` 追加白名单事件，批量计划内执行的 WeStock 查询也有独立结果和耗时。日志写入失败记录在服务日志中，咨询继续运行。清理命令检查原进程是否仍存活，把符合条件的异常残留转为可诊断的归档。历史轮次可直接按时间和来源检查，答复质量通过评测回放核对。

## 7. 回归验证

目录迁移与提示词修订分阶段完成。目录迁移按原有命令、工具名称与 schema、路由参数、状态文件路径和格式验证。提示词应用后，回归比较系统提示词加载、16 个工具、同参直调与批量复用、同市场基准、三地日历、正式提交、飞书隔离及交付后持久化。语义回放比较工具、参数、证据与最终交付状态，允许模型措辞随运行变化。

| 验收渠道 | 检查内容 |
| --- | --- |
| `npm run check` | TypeScript、Pi 与 WeStock 模拟链路、Pi 终端会话承接与取消、飞书旧会话与分段失败、钉钉回调确认与去重、会话隔离、回复过期和部分发送。 |
| `npm run doctor` | 本机 CLI 版本、沪深京／港股／美股日历参数、Pi 模型配置和各 IM 启用状态。 |
| [飞书问题回放](../evaluation/README.md) | 用真实 Pi 模型和 WeStock 复跑直接查价、深度估值、ETF、严格历史冻结和跨市场交易日。核对最终答复、每条关键证据的时点、实际有效数据和人工评审结论。 |
| 已配置飞书的测试会话 | 核对 `/health`、普通咨询与 `/consult`、附件读取、进度与回复、同一用户追问以及成员隔离。与终端对照同一咨询的场景和交付口径。 |
| 已配置钉钉的测试会话 | 核对私聊和群聊 @、白名单、Markdown 回复、私聊追问与两平台同时运行。 |

重构验证以迁移前工作区为代码基线。真实模型回放需要配置 Pi 模型与鉴权，飞书收发需要测试应用凭据与白名单。既有评测记录可供后续端到端回归对照。

**后续质量改进。** 既有回放首轮 21 题中 13 题完成正式交付，暴露了跨时点归因、概率证据只满足字面检查，以及深度题超时等问题。真实回放用例应继续检查这些问题。方案中的目录迁移与这些行为改进应分开提交，以便识别每次变更带来的影响。[既有评测与代表性复测](../evaluation/assessment.md)
