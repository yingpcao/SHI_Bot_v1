# Shi 钉钉咨询调用时序与会话管理

以 TP001 私聊里点击「贵不贵」、填写「山东黄金」为例。钉钉先确认收到了表单，Shi 再核定证券、读取已发布的估值情景、查询本轮行情。核验后的答复以 Markdown 发回原会话，卡片根据发送结果更新。

TP001 于 2026-12-16 切换至已发布的 V5 模板。下文包括「看今天」「看近期」和「更多问题」的处理流程。

- 想追踪一笔咨询，先看 §2.2 的共用流程和 §2.3 的卡片回调。想查基线是否参与分析，直接看 §2.4。
- 模块说明见[设计文档](design.md)，模板和钉钉配置见[卡片部署](dingtalk-cards.md)，报告格式见[基线融合说明](baseline-fusion-2026-12-15.md)。图中函数名可在项目内搜索。

## 0. 一页总览

```mermaid
flowchart TD
    START["启动脚本 · main.ts · service.ts"] --> AD["钉钉适配器"]
    DING["钉钉 Stream"] --> AD
    AD -->|文字| IM["handler.ts · 授权与排队"]
    AD -->|卡片动作| IC["intake-cards.ts · 表单状态"]
    IC -->|有效提交| IM
    IM --> CS["consult.ts · 创建本轮状态，核对标的"]
    CS -->|符合直答条件| QUICK["程序直答 · 按需读取证据"]
    QUICK --> OUT
    CS -->|需要模型| PI["内层 Pi SDK · 按轮创建"]
    PI --> EX["extension.ts · 咨询计划与工具"]
    EX -->|决策计划| BL["baseline.ts · 本地报告摘要"]
    EX -->|按场景查询| MK["routes.ts · market · WeStock"]
    BL -->|B 行| SR["structured-reply.ts · 证据核验"]
    MK -->|E 行| SR
    SR --> RP["reply/render.ts · 分级排版"]
    RP --> OUT["handler.ts · 正文发送与回执"]
    OUT --> BODY["sessionWebhook · Markdown 正文"]
    OUT --> CARD["progress.ts · 卡片终态"]
    OUT --> STORE["state · 会话和笔记"]
    CS -.-> LOG["_workspace · 单轮审计"]
    OUT -.-> LOG
```

### 文件与职责

| 环节 | 文件 | 入口与职责 |
| --- | --- | --- |
| 启动 | [boot.mjs](../src/boot.mjs) · [main.ts](../src/main.ts) · [service.ts](../src/im/service.ts) | `main → runBot`，加载项目配置，守护子进程与 Stream 连接 |
| 收发 | [dingtalk/index.ts](../src/adapters/dingtalk/index.ts) · [cards.ts](../src/adapters/dingtalk/cards.ts) | `connectDingTalk` 注册回调。接收文字和卡片，分开发送正文和卡片更新 |
| 问题与表单 | [intake.ts](../src/agent/intake.ts) · [intake-cards.ts](../src/im/intake-cards.ts) | V5 将 `INTAKE_TOPICS` 的 13 个问题分在首页和「更多问题」，`cards.act` 处理翻页、选择、返回、校验与提交 |
| 共享 IM | [handler.ts](../src/im/handler.ts) · [progress.ts](../src/im/progress.ts) | `createIMHandler` 管理授权、排队、前文和交付。`trackProgress` 合并进度更新 |
| 单轮咨询 | [consult.ts](../src/agent/consult.ts) · [SYSTEM.md](../.pi/SYSTEM.md) | `consult → tryFollowup` 先尝试直答。需要模型时 `openHost → runTurn`，同一内存会话中最多补修一次 |
| 计划与取证 | [extension.ts](../src/agent/extension.ts) · [routes.ts](../src/agent/routes.ts) | `createShiExtension` 维护本轮状态，启动内层 Pi 时注册 22 个工具。`tunmeng_resolve_subject` 核定证券，`tunmeng_plan` 核对计划，`tunmeng_sector_profile` 处理行业与概念问题 |
| 已发布基线 | [evidence.ts](../src/agent/evidence.ts) · [baseline-drive.ts](../src/agent/baseline-drive.ts) · [baseline.ts](../src/agent/baseline.ts) | `readPublished` 合并手工报告、缓存与云盘候选，返回校验后的情景、核验条件与资料缺口摘要 |
| 公开数据 | [reader.ts](../src/agent/market/reader.ts) · [tools.ts](../src/agent/market/tools.ts) · [cli.ts](../src/agent/market/cli.ts) · [exec.ts](../src/core/exec.ts) | `market.batch/read → execute → queryWestock → run`，复用同轮查询并调用 WeStock |
| 核验与渲染 | [structured-reply.ts](../src/agent/structured-reply.ts) · [reply/render.ts](../src/agent/reply/render.ts) | `indexedEvidence → verifyReply → renderVerified`，由程序填入已核实的字段与复算结果。通用文字解释走 `deliver` |
| 发送与留痕 | [parts.ts](../src/im/parts.ts) · [notes.ts](../src/agent/notes.ts) · [consult-runs.ts](../src/core/consult-runs.ts) | 拆分长消息，按发送结果保存会话，分别记录咨询结果与送达结果 |

---

## 1. 启动时序

### 1.1 双进程模型

`npm run bot -- dingtalk` 启动守护进程，由它创建带 `--child` 参数的子进程。子进程持有 Stream 长连接及卡片表、消息去重表、串行队列和进度状态。SDK 负责心跳，父进程监控连接并在必要时重启子进程。详见 [runBot](../src/im/service.ts#L76) 和 [createWatchdog](../src/im/service.ts#L54)。

### 1.2 时序

```mermaid
sequenceDiagram
    autonumber
    participant PS as 启动脚本
    participant SP as 守护进程
    participant CH as 子进程
    participant DA as 钉钉适配器
    participant GW as 钉钉 Stream
    PS->>SP: main.ts bot dingtalk status
    SP-->>PS: 读取状态文件并检查进程是否存活
    Note over PS: 已运行则退出，以下为首次启动
    opt 配置和环境都未提供 Secret
        PS->>PS: 隐藏输入并放入启动进程的环境
    end
    PS->>SP: main.ts bot dingtalk
    SP->>DA: dingtalkCredentials 检查凭据和白名单
    SP->>SP: 获取 dingtalk-bot 进程锁
    loop 守护进程运行期间
        SP->>CH: spawn 启动 bot dingtalk --child
        SP->>SP: 记录 starting 并接收子进程日志
        CH->>DA: connectDingTalk
        DA->>DA: 注册 TOPIC_ROBOT，有模板时注册 TOPIC_CARD
        DA-->>CH: connecting
        CH-->>SP: 通过 IPC 报告 connecting
        DA->>GW: client.connect
        GW-->>DA: WebSocket 就绪
        DA-->>CH: connected
        CH-->>SP: 通过 IPC 报告 connected
        Note over DA,GW: 每秒检查 client.connected
        opt 启动超时或子进程报告 error
            SP->>CH: 看门狗终止当前子进程
            SP->>SP: 记录 timeout 和 restarting，退避后重启
        end
    end
```

### 1.3 启动期要点

| 事项 | 位置 | 说明 |
| --- | --- | --- |
| 凭据来源 | [dingtalkCredentials](../src/adapters/dingtalk/index.ts#L14) | 分别读取 `config.json` 的 `dingtalk.client_id` 和 `client_secret`，缺项回落到环境变量 `SHI_DINGTALK_CLIENT_ID` 和 `SHI_DINGTALK_CLIENT_SECRET`。同一项两处值不同会报错退出 |
| 关闭 SDK 内部重连 | [connectDingTalk](../src/adapters/dingtalk/index.ts#L180) | 设置 `autoReconnect=false`，由父进程负责重启。初始化订阅列表后再注册机器人与卡片回调 |
| 状态文件 | [service.ts](../src/im/service.ts#L110) | `state/dingtalk-bot-status.json` 存放父子进程 ID、连接状态及更新时间 |
| 查询状态 | [service.ts](../src/im/service.ts#L85) | `status` 读取状态文件并以 `pidAlive` 检查进程，进程停止时输出 `stopped` |
| 超时与重启 | [createWatchdog](../src/im/service.ts#L54) | 启动预算 180 秒，已连接后进入恢复状态可有 120 秒。明确收到 `error` 时下一次检查即处理。重启退避从 5 秒起倍增，封顶 300 秒，子进程存活超过 600 秒后重置 |
| 单机互斥与退出 | [service.ts](../src/im/service.ts#L104) | `Lock` 持有 `state/dingtalk-bot.lock`。收到退出信号后，父进程通知子进程断开，更新状态并释放锁 |

---

## 2. 收到消息后的处理时序

### 2.1 入口与分流

[onMessage](../src/adapters/dingtalk/index.ts#L111) 接收 `TOPIC_ROBOT`。适配器读取 `headers.messageId` 作为本次回调的 ACK 凭据，解析消息、校验白名单，再按会话和消息 ID 去重。

1. [parseMessage](../src/adapters/dingtalk/index.ts#L37) 要求会话、发送人、消息 ID 和会话类型有效。群聊显式标记未被 @ 时跳过。只接受尚未过期、带 `session` 参数且地址匹配 `https://oapi.dingtalk.com/robot/sendBySession` 的回复链接。
2. [authorized](../src/im/handler.ts#L47) 要求应用启用，聊天和用户同时命中白名单。同一 `[chatId, msgId]` 在 webhook 有效期内只受理一次。去重表上限为 5000 条。
3. `/menu`、「菜单」或「咨询菜单」先 ACK 再投放卡片。普通文字先交给 `handle` 排队，立即 ACK，再等待业务完成。收到卡片动作后走 [onCard](../src/adapters/dingtalk/index.ts#L146)，仅当回调产出有效 `intake` 时启动咨询。

### 2.2 文字与卡片共用的一轮咨询

钉钉经 `createIMHandler` 直接调用 `consult()`。终端专用的 `shi/consultation` 不参与钉钉请求。图中以决策咨询为主线，也标出无需启动模型的分支。卡片怎样产生 `intake` 见 2.3 节，取证细节见 2.4 节。

```mermaid
sequenceDiagram
    autonumber
    participant AD as 钉钉适配器
    participant IM as handler.ts
    participant CS as consult.ts
    participant PI as Pi 会话
    participant EX as extension.ts
    participant DB as 会话与审计
    AD->>IM: handle 传入文字或已提交的表单
    IM->>DB: startConsultRun 记录开始时间和入口
    IM->>IM: 按应用、会话、发送人排队并跟踪进度
    IM->>DB: dequeued 后检查时限，读取可用前文
    IM->>CS: consult 传入 request、deadline、run 和 baseline=auto
    CS->>EX: 注入本轮基线读取器，createShiExtension 创建工具与证据表
    CS->>EX: tryFollowup 核对标的并尝试直接处理
    alt 已得到答复
        EX-->>CS: 直答、澄清或可用的阶段结果
    else 需要模型判断
        CS->>PI: openHost 加载 SYSTEM.md 和回复风格，runTurn 提交请求
        opt 标的代码未知
            PI->>EX: tunmeng_market_search 核定代码
            EX-->>PI: 返回匹配结果
        end
        PI->>EX: tunmeng_plan 核定标的、场景、时间
        EX-->>PI: 按计划返回基线、市场证据和标的笔记
        opt 需要补查或复算
            PI->>EX: 查询市场资料或调用 tunmeng_calculate
            EX-->>PI: 本轮资料、计算结果或缺口
        end
        PI->>EX: tunmeng_submit 提交 structured
        EX->>EX: verifyReply 核验字段，保留有效内容
        opt 正常结束但仍无答案且有剩余预算
            EX-->>PI: 返回校验问题及修正提示
            CS->>EX: beginRepair 锁定本轮证据
            CS->>PI: 同一会话补修一次，上限 8 秒或 35 秒
            PI->>EX: 修正字段或按要求仅提交态度
            EX->>EX: mergeVerified 合并已核实部分
        end
        CS->>PI: dispose 释放本轮会话
        CS->>EX: 必要时 finishPartial 保留已核实内容
    end
    CS->>EX: finish 核对标的范围并生成咨询结果
    EX-->>CS: text、codes、answered、partial、commit
    CS-->>IM: 咨询结果
    IM->>AD: 停止常规刷新，调用 message.reply
    AD-->>IM: 正文回执 sent / partial / failed
    opt answered 且正文全部发送成功
        IM->>EX: commit，阶段结果仅可登记已展示消息
        IM->>DB: 保存已发送答复作为后续前文
    end
    IM->>DB: audit.finish 记录送达结果并归档
    IM->>AD: progress.finish 按回执更新卡片终态
```

- 纯文字私聊可使用最近 48 小时的前文。卡片提交自带问题类型与标的，跳过上一轮文字前文，仍可读取该标的的咨询笔记。
- `tunmeng_submit` 的校验通过后，程序保留已生成的答复。补修仍有缺口时，优先返回已核实事实、可保留的分析和「仍需确认」。若既没有可用证据也无法构造阶段结果，才可能返回通用失败提示。
- [replyDingTalk](../src/adapters/dingtalk/index.ts#L72) 以 Markdown 顺序发送各段。所有分段均收到 HTTP 成功且 `errcode=0` 才记为 `sent`。该回执能确认平台受理，无法确认手机端已读。

### 2.3 从菜单到表单再到答复

```mermaid
sequenceDiagram
    autonumber
    participant D as 钉钉用户及平台
    participant AD as dingtalk/index.ts
    participant IC as intake-cards.ts
    participant CD as dingtalk/cards.ts
    participant IM as handler.ts
    D->>AD: TOPIC_ROBOT 发送 /menu
    AD-->>D: 确认 Stream 回调
    AD->>IC: cards.open 保存发起人和回复通道
    IC-->>AD: outTrackId 与初始菜单
    AD->>CD: sendCard
    CD->>D: 获取或复用令牌，createAndDeliver 投卡
    alt 未确认投放
        AD->>IC: 移除卡片记录
        AD-->>D: 通过 sessionWebhook 回文字菜单
    else 投放成功
        D->>AD: TOPIC_CARD 选择「贵不贵」
        AD->>IC: cards.act 校验身份、会话、有效期及 revision
        IC-->>AD: form 视图，topic 为 valuation
        AD-->>D: ACK 携带 cardData 显示输入框
        D->>AD: TOPIC_CARD 填写「山东黄金」并提交
        AD->>IC: cards.act 校验表单并推进版本
        IC-->>AD: submitted 视图和 intake
        AD-->>D: ACK 携带「已收到」视图
        AD->>IM: handle 启动共用咨询流程
        opt 运行期间有进度变化
            IM->>CD: cards.progress 沿用 outTrackId
            CD->>D: PUT /v1.0/card/instances
        end
        IM->>AD: message.reply 发送 Markdown
        AD->>D: POST /robot/sendBySession
        D-->>AD: 正文发送回执
        AD-->>IM: 汇总各段发送结果
        IM->>CD: 归档后更新卡片终态
        CD->>D: 已回复、已发阶段结果或发送提醒
    end
```

- [createDingCardSender](../src/adapters/dingtalk/cards.ts#L31) 通过 `POST /v1.0/oauth2/accessToken` 获取令牌，通过 `POST /v1.0/card/instances/createAndDeliver` 发卡。投放成功需核对 `success`、返回的 `outTrackId` 和 `deliverResults[0].success`。未配置模板或缺少所需身份信息时直接退回文字菜单。
- 「更多问题」（V4 为「更多查询」）回传 `move=more`，仅切换页面。首次选择问题只打开表单。提交后生成 `{ topic, subject, question? }`，本轮 ID 为 `card:<outTrackId>:<revision>`。映射见 [INTAKE_TOPICS](../src/agent/intake.ts)。
- [cards.act](../src/im/intake-cards.ts#L93) 遇到旧版本只回当前视图，避免重复生成咨询。有效期取 15 分钟和原 webhook 到期前 10 秒中较早者。私聊「再问这只」可复用合规标的，选一般问题直接提交，选「挑战我的判断」则打开表单补充观点。群聊不回显表单内容。

**V5 的分支取证**

- 「看今天」回传 `drawdown`，「看近期」回传 `recent`。[扩展](../src/agent/extension.ts) 按所选问题指定 `movement=today` 或 `movement=recent`，当前走势默认使用 `direct + drawdown`。[路由](../src/agent/routes.ts) 查询交易日历、报价、日 K、公告和新闻，并对照已核定的同市场基准。近期默认近 5 个交易日，用户指定区间优先。普通文字复盘和这两张卡片共用 [D · 盘面解读](reply.md)。`tunmeng_plan` 自动执行 `tunmeng_movement_compare`，当日 A 股用分钟末价格对照各自昨收，核验消息先后。
- [结构化校验](../src/agent/structured-reply.ts) 要求「可能的影响因素」引用个股涨跌字段，并提供至少一项对照或事件线索。每项对照都要与个股同市场、同日、同来源工具且同字段。每条同股公告或新闻都需核实在波动前已公开。同期变化只能提示可能的解释。依据不足会触发 `movement_basis`，补修后仍无依据就省略解释，保留已核实事实和缺口。
- 「能买吗」默认结合 `timing` 和 `valuation`，核对入场与等待条件。「还拿吗」映射到 `hold`，默认结合 `drawdown` 和 `valuation`，检查公告与经营变化是否动摇原买入理由。

### 2.4 估值基线怎样进入股票分析

「贵不贵」需要回答两个问题，报告里的区间在什么条件下成立，以及当前市场资料是否支持这些条件。图中以 `decision + current + valuation` 为例。普通决策计划并行取基线与市场资料，专项经营假设复核需先读报告再选择查询组合。现金流快捷追问可在启动模型前通过同一读取器取得报告。

```mermaid
sequenceDiagram
    autonumber
    participant PI as Pi 会话
    participant EX as extension.ts
    participant BL as 基线读取器
    participant GD as Python 与 Google Drive
    participant MK as routes.ts 与 market
    participant SR as structured-reply.ts
    participant RP as reply/render.ts
    PI->>EX: tunmeng_plan 指定已核定的证券和估值场景
    EX->>EX: normalizePlan 检查标的与时间口径
    par 读取基线
        EX->>BL: readPublished 传入已核定主标的与本轮北京时间日期
        BL->>BL: 扫描手工报告和 drive 缓存，按估值日择新
        opt 已授权的 A 股查询且需要检查更新
            BL->>GD: 共用目录索引，按完整代码筛选后按需取 JSON
            GD-->>BL: 文件内容或失败状态
            BL->>BL: 核验发布条件，合格才缓存，失败保留本地结果
        end
        alt 有合格报告
            BL-->>EX: 代码、版本、发布日、证据截止日、摘要
            EX->>SR: indexedEvidence 索引情景表和核验表
            SR-->>EX: B 行，保留报告出处
        else 无合格报告
            BL-->>EX: 保留基线缺口
        end
    and 查询市场资料
        EX->>MK: readPlanEvidence 调用 planCalls 和 market.batch
        MK->>MK: 查询报价、财报、公司资料、机构预期，按需查行业
        MK-->>EX: 每份可用市场表格触发索引回调
        EX->>SR: indexedEvidence 编号市场表格
        SR-->>EX: E 行，保留报价时点与币种
    end
    EX-->>PI: 交回本轮模板、证据、资料缺口和可用笔记
    PI->>EX: tunmeng_submit 提交带段内引用的分析
    EX->>SR: verifyReply 校验字段、证券、日期与币种
    alt 有字段无法核验
        SR-->>EX: 已核实部分和问题清单，按 §2.2 补修
    else 核验通过
        EX->>RP: renderVerified 按本轮模板排版
        RP-->>EX: 判断、关键数据、资料时点与必要缺口
    end
```

| 咨询口径 | 基线处理 | 答复依据 |
| --- | --- | --- |
| 当前决策 `decision + current` | 按主标的逐只择新，基准指数不随主标的自动读取 | 可引用 B 行的情景与核验条件，搭配 E 行的本轮报价、财报等 |
| 明确要求事后回看 `decision + hindsight` | 按本轮可用资料读取 | 标注「含后见信息」，避免混同历史当时可知资料 |
| 纯查价或走势解读 `direct` | 跳过基线 | 查价按需取数，走势解读按所选时段核对行情和事件 |
| 指定日行情 `historical_quote` | 跳过基线 | 只查询对应日期的报价与交易日历 |
| 按当时信息决策 `frozen` | 读取报告前结束 | 当前缺少合格冻结证据，直接告知限制 |
| 目录缺失、未发布、报告不合格 | 逐个尝试更早候选，找不到有效报告就保留缺口 | 继续使用本轮公开资料，不能把缺少基线解释成看空 |

**从文件定位到一句判断**

1. [读取器](../src/agent/baseline-drive.ts) 每轮扫描 `stocks/<证券代码>/` 和其中的 `drive/` 缓存，统一 `600547.SH` 与 `sh600547` 的写法，核对文件名、正文和请求中的代码。本地与云盘使用[同一套校验](../src/agent/baseline.ts)，要求 `date ≤ imported ≤ 本轮日期`。报告日对应证据截止日，导入日对应发布日期。
2. [扩展](../src/agent/extension.ts) 只注入可分享摘要。缺口支持文本和带 `item` 的对象，后者只提取 `item`。报告全文和缺口原文摘录不进入模型。`tunmeng_research_read` 是内部来源标识，模型没有额外的报告读取工具。
3. [结构化提交](../src/agent/structured-reply.ts) 可引用 `{"row":"B1.2","field":"合理价值区间"}` 和 `{"row":"E1.1","field":"price"}`。行号由本轮工具实际返回，示例编号不能跨轮复用。比较现价和估值时，提示词要求同一条判断同时引用同股、同币种的报价与区间。字段校验只核实引用及原值，判断是否成立仍依赖分析本身。
4. 普通速览在判断旁展示数据，省去来源列表与基线版本行。完整依据模式按基线和行情分组编号，保留引用报告的版本、发布日期与证据截止日。基线时点价不能充当本轮报价。详见[回复模板](reply.md)。

### 2.5 进度卡片为什么不会刷屏

[trackProgress](../src/im/progress.ts#L27) 只消费审计事件。正常提交卡片后约 3 秒首次刷新，文字提问约 2 秒后创建进度卡，排队时约 1 秒。提前完成的文字咨询会省去进度卡。

- 多个市场工具并行返回时合并更新。首次更新后，变化通常至少间隔 5 秒再发，无变化时约每 30 秒刷新一次用时。连续两次更新失败或首次创建失败就停止常规刷新，正文仍会正常尝试发送。
- 卡片提交沿用原 `outTrackId`，文字咨询由 [textProgress](../src/adapters/dingtalk/cards.ts#L101) 新建一张进度卡。卡片依赖模板和可识别的组织成员身份。
- 「已查到几类资料」统计可用的市场工具类别。进度卡没有单独的基线计数。

---

## 3. Session 与上下文管理

### 3.1 五层状态一览

| # | 状态 | 存放位置 / 键 | 生命周期 | 内容 |
| --- | --- | --- | --- | --- |
| 1 | 内层 Pi 会话 | **按需创建**，[`SessionManager.inMemory(ROOT)`](../src/agent/consult.ts) | 模型路径的一次咨询，`host.dispose()` 即销毁 | 系统提示词与回复风格、本轮请求、工具往返和可能的补修 |
| 2 | 单轮业务状态 | [`createShiExtension`](../src/agent/extension.ts) 闭包 | 每次咨询，含程序直答 | 标的、计划、证据、复算、笔记草稿、提交与补修状态 |
| 3 | IM 会话引用 | `state/sessions/dingtalk/<sha256([platform, clientId, chatId, senderId])>.json` | 持久，滚动保留 **35 轮** | `ids`、`at`、`codes`、`subjectName`、`pendingSubject`、问题最多 1800 字和答复最多 5400 字，新轮置顶 |
| 4 | 咨询笔记 | `state/sessions/consultations/<sha256(scope)>.json` | 持久，每 scope 最多 **20 个标的** | `facts`（逐字引用用户原话）、`hypotheses`（标注 unconfirmed）、`pendingQuestion`、`revision`、完整决策、历史判断和已展示消息 |
| 5 | 单轮审计 | `_workspace/runs/<run-id>/` → 完成后整目录进 `archive/` | 归档 30 天后清理 | `summary.json`（来源/耗时/咨询结论/送达）+ `audit.jsonl`（事件流，≤400 条） |
| — | 进程内瞬态 | `pending` 队列、`seen` 去重表、`cards` 卡片表、`trackProgress` 节流、`ModelRuntime` 缓存 | **子进程存活期** | 见 §3.5 |

[scopeKey](../src/im/handler.ts#L58) 以平台、应用、会话和发送人计算摘要，钉钉会话与笔记按相同维度隔离。笔记文件再对 scope 计算摘要。估值基线是管理员发布的共享资料，按证券和日期读取，独立于个人会话。

### 3.2 前文和笔记

咨询状态逐轮重建，内层 Pi 按需启动。跨轮上下文来自以下两处。

1. [前文摘要](../src/im/handler.ts#L110) 通过 `prior` 传入代码、用户提问与已发送答复。私聊文字取最近 48 小时内的最新一轮。群聊和卡片提交不自动附带前文。钉钉适配器当前没有提供 `replyToId`。
2. [咨询笔记](../src/agent/notes.ts)可供计划、依据回看及部分直接追问使用。用户原话、未确认假设和待追问事项帮助理解语境。新判断的行情和基线要在本轮重新核对。

**保存条件**

- [共享处理器](../src/im/handler.ts#L120) 在 `answered` 为真且回执为 `sent` 时保存会话前文，最多 35 轮。
- [`response.commit()`](../src/agent/extension.ts) 对完整送达的阶段结果只登记实际展示的消息，不提交笔记草稿或覆盖上次完整决策。该轮仍可用作 IM 前文。
- [笔记校验](../src/agent/notes.ts#L43) 要求用户引文逐字匹配本轮原话，假设所引用的工具资料也要在本轮证据中找到。只有最终正文实际提出的问题才会保留为待追问事项。
- [持久化](../src/core/storage.ts#L30) 使用文件锁和临时文件原子替换，避免并发覆盖咨询笔记。

### 3.3 同一会话的串行队列

[createIMHandler](../src/im/handler.ts#L62) 在 `pending` 中按 `scopeKey` 维护队列。每一轮等待同键前序任务完成，前序任务抛错也能继续。清理队列时只允许队尾任务移除当前键。

正文发送及审计归档完成后，下一轮即可运行。最后一次卡片更新由当前请求单独等待，因此慢更新不会阻塞后续咨询。

### 3.4 每轮预算怎么算

排队与填写表单会消耗原 webhook 的有效时间。下表的单轮咨询预算从进入 `consult` 起计算。

| 约束 | 数值 | 位置 |
| --- | --- | --- |
| webhook 预留发送时间 | `consultUntil = sessionWebhookExpiredTime - 10s` | [文字入口](../src/adapters/dingtalk/index.ts#L138) · [卡片入口](../src/adapters/dingtalk/index.ts#L168) |
| 单轮咨询总预算 | 默认 `min(consultUntil - now, 240s)` | [consult.ts](../src/agent/consult.ts) |
| 补修轮预算 | 速览、直查、非深度盘面或非深度且未确定模式时最多 8 秒，其余最多 35 秒，均受剩余时间限制 | [repairLimitMs](../src/agent/extension.ts) |
| 单条 westock 查询 | 25s（K线/财报/研报可到 30-35s） | [cli.ts:89](../src/agent/market/cli.ts#L89) |
| 并发行情读 | 最多 6 路 | [reader.ts:23-35](../src/agent/market/reader.ts#L23-L35) |
| 单轮查询额度 | 最多 90 次 | [reader.ts:57](../src/agent/market/reader.ts#L57) |
| 分段发送 | 每段最多 3200 字，单段超时取 10 秒和 webhook 剩余时间的较小值 | [replyDingTalk](../src/adapters/dingtalk/index.ts#L72) |

[模型运行超时](../src/agent/consult.ts) 后会尝试中止 Pi 会话。若 [finishPartial](../src/agent/extension.ts) 能保留已核实资料或说明取证缺口，咨询结果可记为 `partial`。没有生成可交付答复时才保留 `timeout` 等失败状态。

### 3.5 子进程重启的代价

子进程重启会清空 `seen`、`cards`、`pending` 和进度状态。旧卡片的 `outTrackId` 无法再匹配表单，用户可以重新发送「菜单」。尚未完成的咨询也可能需要重新提交。若平台重投仍在有效期内的消息，清空后的去重表无法识别旧消息。

`ModelRuntime` 在进程内缓存，重启后第一次需要模型的咨询会重新加载模型配置。

### 3.6 其他入口的差异（对照）

| 入口 | 审计来源字段 | Pi 会话 | 上下文来源 | 代码 |
| --- | --- | --- | --- | --- |
| 钉钉 | `dingtalk` | 需要模型时新建内存会话 | §3.2 两条通道 | [index.ts](../src/adapters/dingtalk/index.ts) |
| 飞书 | `feishu` | 同上 | 同上，另支持 `replyToId` 引用回复、图片/文档附件 | [adapters/feishu/index.ts](../src/adapters/feishu/index.ts) |
| Pi 终端 `npm run shi` | `terminal` | 外层落盘 `state/sessions/terminal`，按需创建内层会话 | 会话分支里的 `shi-confirmed-turn` 自定义条目（[shi-cli.ts:28-35](../.pi/extensions/shi-cli.ts#L28-L35)），`scope = "terminal:" + sessionId` | [shi-cli.ts](../.pi/extensions/shi-cli.ts) |
| `npm run consult` | `cli` | 需要模型时新建内存会话 | 无自动带入的上一轮问答 | [main.ts:10-30](../src/main.ts#L10-L30) |

四个入口都将 `baseline: "auto"` 传给 `consult()`，由咨询宿主创建本轮基线读取器。只有进入模型分支时才加载 `.pi/SYSTEM.md`、创建内层会话并注册 22 个工具。详见[架构设计](design.md)。

---

## 4. 按轮排查

```mermaid
flowchart TD
    Q[用户说没回复/回复奇怪] --> A{看哪一层}
    A -->|连接| S1["state/dingtalk-bot-status.json<br/>npm run bot -- dingtalk status"]
    A -->|入站| S2["logs/dingtalk-sdk.log"]
    A -->|本轮| S3["_workspace/archive/&lt;run-id&gt;/summary.json<br/>consultation × delivery 两个维度"]
    A -->|细节| S4["audit.jsonl 事件流<br/>started/dequeued/host_start/model_turn/tool_start/market_read/reply_check/delivery_start/finished"]
    A -->|上下文| S5["state/sessions/dingtalk/&lt;key&gt;.json<br/>state/sessions/consultations/&lt;digest&gt;.json"]
```

### 4.1 怎样读懂一次交付

从 `summary.json` 先看 `consultation` 和 `delivery` 两列，再用 `audit.jsonl` 定位耗时。

| consultation | delivery | 卡片终态 | 含义 |
| --- | --- | --- | --- |
| `answered` | `delivered` | 已回复 | 答复通过校验，全部正文分段获平台确认 |
| `partial` | `delivered` | 已发阶段结果 | 已核实内容和缺口已完整发出 |
| `answered` 或 `partial` | `partial` | 仅部分送达 | 只有部分正文分段获平台确认 |
| 任意 | `failed` | 发送未确认 | 正文没有一段获平台确认 |

- 卡片终态以存在可更新的卡片、版本有效且更新成功为前提。`started → dequeued` 是排队等待，`dequeued → delivery_start` 包含咨询和补修，`delivery_start → finished` 包含发送及必要的会话保存。最后一次卡片更新在归档后发起，未计入 `durationMs`。
- `baseline_read` 记录读取耗时和最终来源。来源 `manual`、`cache`、`drive`、`none` 分别表示手工版、磁盘缓存、本轮下载和无可用报告。状态 `local_only` 表示仅使用本地，`current` 表示沿用已有版本，`updated` 表示已下载并缓存，`cache_error` 表示本轮可用但写入失败。
- `missing` 表示没有匹配的适用版本，`invalid` 表示候选未通过校验。`timeout`、`cancelled` 或 `unavailable` 时检查调用时限、网络和授权，可用管理员终端运行 `python scripts/download_valuation_reports.py --list`。配置方法见 [README](../README.md#首次连接-google-drive)。
- `baseline_read` 说明报告是否读到。普通正文默认隐藏来源与版本行。核对实际引用时，可在提问中要求「列出全部依据」，或对已保存的完整决策追问「查看上次依据」。
- [messageHash](../src/core/consult-runs.ts#L60) 保存受理 ID 的 SHA-256 摘要。文字用钉钉消息 ID，卡片用 `card:<outTrackId>:<revision>`。回调 ACK 使用的 `headers.messageId` 与这两者用途不同。
- [日志清理](../src/core/consult-runs.ts#L120) 通过 `npm run logs:gc` 运行。原进程已退出且超过 24 小时未更新的残留轮次会被归档，未完成者标记为 `interrupted`。已完成超过 30 天的归档会被清理。
- 单轮审计只存结构化元数据，不保存提示词、工具入参原文或模型输出。

### 4.2 基线接入的离线回放

使用本地 2026-12-15 报告快照，将咨询日期固定为同日。回放使用钉钉适配器、共享 IM 处理器、Pi 会话和真实报告读取器，模拟模型工具选择、WeStock 返回和钉钉接口。该测试检查表单、证据流转、正文分组和卡片终态，无法测量线上耗时或投资判断质量。

| 模拟提问 | 报告版本 | 可索引情景 / 核验项 | 正文与终态 |
| --- | --- | --- | --- |
| 贵不贵 · 美格智能 | v2.0 | 4 / 7 | 两组资料，已回复 |
| 还拿吗 · 山东黄金 | v1.0 | 3 / 5 | 两组资料，已回复 |
| 能买吗 · 工商银行 | v2.0 | 3 / 5 | 两组资料，已回复 |
| 能买吗 · 华锡有色 | 本地无报告 | 无 | 行情及缺口，已发阶段结果 |

四轮各发送一条模拟 Markdown 正文。数量列为报告内可用的条目数，实际回复只展示选中并通过校验的部分。独立回归用例见 [baseline.test.ts](../test/baseline.test.ts)、[dingtalk.test.ts](../test/dingtalk.test.ts) 和 [pi-flow.test.ts](../test/pi-flow.test.ts)，项目检查命令为 `npm run check`。

## 5. 已知边界

1. 钉钉回复受原消息 `sessionWebhookExpiredTime` 限制。输入表单、排队和深度分析都会消耗剩余时间。
2. 钉钉当前只解析文字和卡片输入，未接入附件与引用回复。群聊每轮需要写清标的。
3. 进度卡依赖模板、`staffId` 和 `corpId`。若消息提供 `chatbotCorpId`，还需与发送方组织一致。
4. [normalizeCode](../src/agent/market/tools.ts#L71) 不猜交易所。裸六位数字要先搜索并确认证券。
5. `stocks/` 包含手工报告与按需下载的缓存，不随 Git 同步。本地每轮重新扫描，云盘索引默认每 10 分钟按需刷新。报告可用性按估值日和导入日判断，不能据此还原某一历史时刻的完整信息。
6. 报告摘要超过 5800 字符时尝试紧凑渲染，扩展最多取前 6000 字符。极长报告的尾部内容可能没有进入证据表。
