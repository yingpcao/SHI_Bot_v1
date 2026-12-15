# 钉钉 Bot 调用时序与会话管理

本文按"启动 → 收到消息 → 单轮咨询 → 回复与落盘"的顺序，梳理 Shi 钉钉机器人实际经过的代码与模块，并说明各类 session / 上下文分别存在哪里、活多久。

- 行号对应 `Dec 13` 工作区快照，改动后请以函数名为准。
- 架构层面的模块边界与重构决策见 [设计文档](design.md)；卡片模板与钉钉侧配置见 [钉钉咨询卡片部署](dingtalk-cards.md)。

## 0. 一页总览

```mermaid
flowchart LR
    subgraph 进程
      PS[start-dingtalk.ps1] --> SUP[im/service.ts<br/>supervisor]
      SUP -- spawn + IPC --> CHILD[im/service.ts --child<br/>常驻进程]
      CHILD --> ADP[adapters/dingtalk/index.ts<br/>Stream 收发 / 卡片投放]
      ADP --> HND[im/handler.ts<br/>白名单·排队·前文·交付]
      HND --> CON[agent/consult.ts<br/>Pi 单轮会话宿主]
      CON --> EXT[agent/extension.ts<br/>16 个工具 + 单轮状态]
      EXT --> RT[agent/routes.ts<br/>场景取证编排]
      EXT --> RD[agent/market/reader.ts<br/>缓存·限流·证据]
      RT --> RD
      RD --> TL[agent/market/tools.ts] --> CLI[agent/market/cli.ts] --> WS[westock 可执行文件]
      EXT --> SR[agent/structured-reply.ts<br/>行/字段核验] --> OUT[答复文本]
      HND --> ADP
      ADP --> DING[钉钉开放平台]
    end
    subgraph 状态
      ST[state/ 会话与进程状态]
      WS2[_workspace/ 单轮审计]
      LG[logs/ 服务日志]
    end
    HND --- ST
    EXT --- ST
    CHILD --- ST
    SUP --- LG
    HND --- WS2
```

关键分工：

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 入口 | [src/main.ts](../src/main.ts#L5-L9) | `bot` / `consult` / `doctor` / `logs:gc` 四个命令的路由 |
| 引导 | [src/boot.mjs](../src/boot.mjs#L1-L4) | 把 `PI_CODING_AGENT_DIR` 指向项目独立的 `.pi-agent`，关闭遥测 |
| 进程守护 | [src/im/service.ts](../src/im/service.ts#L76-L165) | 进程锁、子进程 spawn、状态落盘、看门狗、退避重启 |
| 平台适配 | [src/adapters/dingtalk/index.ts](../src/adapters/dingtalk/index.ts#L91-L209) | Stream 回调解析、鉴权、去重、sessionWebhook 回复、卡片投放/更新 |
| 共享 IM 逻辑 | [src/im/handler.ts](../src/im/handler.ts#L61-L145) | 命令分流、按会话串行排队、前文注入、交付后持久化 |
| 单轮咨询宿主 | [src/agent/consult.ts](../src/agent/consult.ts#L143-L204) | 读取 `.pi/SYSTEM.md`、创建 Pi 会话、prompt、超时、一次补修、dispose |
| 工具与校验 | [src/agent/extension.ts](../src/agent/extension.ts#L86-L334) | 注册 16 个工具，持有本轮计划/证据/算式/笔记草稿/提交结果 |
| 行情能力 | [src/agent/market/](../src/agent/market/tools.ts) | 12 个 `tunmeng_*` 工具定义、并发与缓存、westock CLI 调用与错误分类 |
| 进度反馈 | [src/im/progress.ts](../src/im/progress.ts#L27-L134) | 把审计事件翻译成"排队中/核对资料/已回复"卡片文案 |

---

## 1. 启动时序

### 1.1 双进程模型

`npm run bot -- dingtalk` 起的是 **supervisor**，它自己不连钉钉，而是 `spawn` 一个 `--child` 子进程去持有 Stream 长连接（[service.ts:120-152](../src/im/service.ts#L120-L152)）。原因是 SDK 自己管 socket 心跳，进程内重连不可信；干脆由父进程"连接不可用就杀掉重来"（[service.ts:53-74](../src/im/service.ts#L53-L74) 注释）。

所有"本轮之内"的内存状态——卡片表、消息去重表、串行队列、进度节流——都挂在**子进程**上（见 §3）。

### 1.2 时序

```mermaid
sequenceDiagram
    autonumber
    participant OP as 运维终端
    participant PS as scripts/start-dingtalk.ps1
    participant SP as im/service.ts (supervisor)
    participant CH as im/service.ts (--child)
    participant DA as adapters/dingtalk/index.ts
    participant GW as 钉钉 Stream 网关
    participant FS as state/ logs/

    Note over OP,PS: 前置：config.json 已 enabled 且配好两份白名单
    OP->>PS: .\scripts\start-dingtalk.ps1
    PS->>SP: main.ts bot dingtalk status
    SP->>FS: 读 state/dingtalk-bot-status.json + pidAlive
    FS-->>SP: running / connection
    OP->>PS: 隐藏输入 Client Secret（只进本进程环境）
    PS->>SP: main.ts bot dingtalk
    SP->>DA: 动态 import + dingtalkCredentials()
    DA-->>SP: clientId / clientSecret（缺失或与环境变量不一致则抛错退出）
    SP->>FS: Lock("dingtalk-bot") 抢占 state/dingtalk-bot.lock
    loop 守护循环
        SP->>CH: spawn node --import src/boot.mjs src/main.ts bot dingtalk --child (stdio ipc)
        SP->>FS: 子进程 stdout/stderr 追加 logs/dingtalk-sdk.log
        SP->>FS: status starting（记录 supervisor pid + child pid）
        CH->>DA: connectDingTalk(reportStatus)
        DA->>DA: new DWClient(keepAlive) / autoReconnect=false / subscriptions=[]
        DA->>DA: registerCallbackListener(TOPIC_ROBOT[, TOPIC_CARD])
        DA-->>CH: onStatus connecting
        CH-->>SP: IPC {type: shi-im-status, status: connecting}
        DA->>GW: client.connect()
        GW-->>DA: WebSocket 就绪, client.connected=true
        DA-->>CH: onStatus connected
        CH-->>SP: IPC connected
        SP->>FS: status connected
        Note over DA,GW: 每秒轮询 client.connected，掉线则 onStatus error
        Note over SP: error 起算 120s 恢复窗口；180s 内从未连上判启动失败
        SP->>CH: 超时 → child.kill()
        SP->>FS: status restarting / timeout
        SP->>SP: 退避 5s 起，倍增封顶 300s；存活超 600s 则重置退避
    end
```

### 1.3 启动期要点

| 事项 | 位置 | 说明 |
| --- | --- | --- |
| 凭据只走环境变量 | [index.ts:14-25](../src/adapters/dingtalk/index.ts#L14-L25) | `SHI_DINGTALK_CLIENT_ID` / `SHI_DINGTALK_CLIENT_SECRET`；与 `config.json` 的 `client_id` 同时存在时必须一致 |
| 关闭 SDK 内部重连 | [index.ts:178-180](../src/adapters/dingtalk/index.ts#L178-L180) | `autoReconnect=false`、`subscriptions=[]`，订阅交给 Stream 网关在建 ticket 时注册 |
| 状态文件 | [service.ts:110-113](../src/im/service.ts#L110-L113) | `state/dingtalk-bot-status.json`：`supervisor`、`child`、`connection`、`updatedAt` |
| `status` 子命令 | [service.ts:85-90](../src/im/service.ts#L85-L90) | 不建连接，只读状态文件并用 `pidAlive` 判断是否真在跑；进程不在时输出 `connection: "stopped"` |
| 单机互斥 | [service.ts:104-105](../src/im/service.ts#L104-L105) | `Lock` 写 `state/dingtalk-bot.lock`，持有者已死或空锁超 5s 才允许抢占 |
| 退出清理 | [service.ts:159-164](../src/im/service.ts#L159-L164) | `Ctrl+C` → abort → 父进程 disconnect 子进程 → 写 `stopped` 并释放锁 |

---

## 2. 收到消息后的处理时序

### 2.1 入站校验链（在业务逻辑之前）

`TOPIC_ROBOT` 回调进入 [onMessage](../src/adapters/dingtalk/index.ts#L106-L140)，顺序是硬性的：

1. **取 `headers.messageId`** —— 它同时是本次回调的 ACK 凭据。
2. **`parseMessage`**（[index.ts:32-54](../src/adapters/dingtalk/index.ts#L32-L54)）：要求 `msgId`/`conversationId`/`senderId` 齐备、`conversationType` ∈ {1 私聊, 2 群聊}、群聊必须 `isInAtList !== false`；解析 `sessionWebhook` 并校验 `origin === https://oapi.dingtalk.com`、`pathname === /robot/sendBySession`、无 userinfo/hash、带 `session` 参数，且 `sessionWebhookExpiredTime` 未过期。任一条不满足 → 返回 `undefined`，只 ACK 不回复。
3. **白名单 `authorized`**（[handler.ts:46-50](../src/im/handler.ts#L46-L50)）：`enabled === true` 且 `allowed_chats` 含 `conversationId` 且 `allowed_users` 含 `senderId`。
4. **去重 `seen`**（[index.ts:110-119](../src/adapters/dingtalk/index.ts#L110-L119)）：键 `[chatId, msgId]`，值存 webhook 到期时间；未到期重复回调直接 ACK 丢弃。容量 5000，超限时先清过期项。
5. **命令分流**：`/menu`「菜单」「咨询菜单」走卡片路径（§2.3）；其余进 `handle()`。
6. **ACK 时机**：文字路径先 `handle(...)` 入队，再 `acknowledge`，最后才 `await work`——排队期间不占用钉钉回调超时。

### 2.2 纯文字咨询（主路径）

```mermaid
sequenceDiagram
    autonumber
    participant GW as 钉钉 Stream
    participant AD as dingtalk/index.ts onMessage
    participant HD as im/handler.ts handle
    participant PR as im/progress.ts trackProgress
    participant CS as agent/consult.ts consult
    participant PI as Pi AgentSession
    participant EX as agent/extension.ts 工具
    participant RD as market/reader.ts
    participant CL as market/cli.ts
    participant WS as westock 可执行文件
    participant ST as state/ 与 _workspace/
    participant DK as oapi.dingtalk.com sessionWebhook

    GW->>AD: TOPIC_ROBOT 回调 headers+data
    AD->>AD: parseMessage + authorized + seen 去重
    AD->>HD: handle({chatId, senderId, text, consultUntil=until-10s, writeProgress, reply})
    AD-->>GW: socketCallBackResponse(messageId)
    HD->>HD: authorized 二次校验 + key=scopeKey([platform,clientId,chat,sender])
    HD->>HD: 判定 deep / helpCommand / isConsult
    HD->>PR: trackProgress(writeProgress, queued=是否已有前序任务)
    HD->>ST: startConsultRun("dingtalk", deep, msgId, progress.observe)
    Note over ST: 建 _workspace/runs/run-id 目录，内含 summary.json 与 audit.jsonl
    HD->>HD: 挂到 pending.get(key) 之后（同一会话串行）
    AD->>DK: —（等待，不阻塞回调）
    Note over HD: 轮到本轮，handle 内部开始执行
    HD->>HD: 检查 consultUntil，过期回"本轮等待时间过长"
    HD->>ST: loadJson 读取 state/sessions/dingtalk 下以 key 命名的会话文件
    HD->>HD: 选 prior（intake 无 / 群聊无 / 私聊取 48h 内最近一轮）
    HD->>CS: consult(request, {deadline: consultUntil, run: audit})
    CS->>CS: createShiExtension(request, baseline?, audit) 建立本轮状态闭包
    CS->>CS: configuredModel()（ModelRuntime 按 agentDir 进程内缓存）
    CS->>ST: readFileSync .pi/SYSTEM.md
    CS->>PI: openHost：SessionManager.inMemory(ROOT) + 注入 shi 扩展工厂 + systemPromptOverride
    PI->>PI: bindExtensions(mode=print) + 覆写 agent.finishTurn
    CS->>PI: session.prompt(payload JSON, {images})
    Note over CS,PI: payload 含 北京时间自然日 / 模式 / 卡片选项 / 本轮用户请求 / 附件 / 前一轮会话资料
    PI->>EX: tunmeng_market_search（未知代码核定）
    EX->>RD: read → scheduled(≤6 并发) → execute
    RD->>CL: queryWestock(["search", keyword, ...])
    CL->>WS: spawn westock（默认 25s 超时）
    WS-->>CL: markdown 表格 / JSON 错误 / AUTH_REQUIRED
    CL-->>RD: 文本 或 WestockReadError→readIssue
    RD-->>EX: 证据文本（已加"引用"列 E1.1…）
    PI->>EX: tunmeng_plan(kind, scenes, codes, time, date, window)
    EX->>RD: readPlanEvidence → batch(planCalls) 并行批量取证
    RD->>CL: 多路 westock（K线/报价/财报/公告/资金/研报…）
    EX-->>PI: 基线说明 + 表格证据 + 该标的咨询笔记
    Note over RD,DK: 上面每次行情读取都会 audit.record market_read，进度卡片合并突发后按 ≥5s 或 ≥30s 刷新
    PI->>EX: tunmeng_calculate（可选，只允许引用本轮已核验数值）
    PI->>EX: tunmeng_submit，字段 structured 或 answer 加 clarify
    EX->>EX: verifyReply 逐行逐字段核验 / deliver 文本与数字核验
    alt 校验不通过
        EX-->>PI: issues + hint（仅一次补修机会）
        PI->>EX: 补修轮 beginRepair → 再次 tunmeng_submit（预算 ≤35s）
    else 校验通过
        EX-->>PI: result 校验通过，答复已保存
        PI->>PI: finishTurn 补丁命中 tunmeng_submit → action=end，立即结束模型循环
    end
    CS->>PI: host.dispose()
    CS->>CS: finishPartial()（未提交但有证据时渲染缺口版）+ setOutcome
    CS-->>HD: {text, codes, answered, partial, commit}
    HD->>DK: POST sendBySession markdown（按 3200 字分段，每段 ≤10s 且不超过 webhook 剩余）
    DK-->>HD: errcode=0 → receipt sent / partial / failed
    HD->>ST: audit.setOutcome + finish → 整目录移入 _workspace/archive
    HD->>PR: progress.finish(delivery, answered)
    PR->>DK: PUT /v1.0/card/instances 卡片显示"已回复/仅部分送达"
    alt answered 为真且全部送达
        HD->>EX: response.commit()
        EX->>ST: 写 state/sessions/consultations 下按 scope 摘要命名的文件（带文件锁）
        HD->>ST: 写 state/sessions/dingtalk 下该 key 的会话文件（新轮置顶，保留 35 条）
    end
```

### 2.3 `/menu` 发卡与卡片回传

```mermaid
sequenceDiagram
    autonumber
    participant GW as 钉钉 Stream
    participant AD as dingtalk/index.ts
    participant IC as im/intake-cards.ts
    participant CD as dingtalk/cards.ts
    participant API as api.dingtalk.com
    participant HD as im/handler.ts
    participant CS as agent/consult.ts

    GW->>AD: TOPIC_ROBOT text=「菜单」
    AD->>AD: isMenuRequest → acknowledge
    AD->>IC: cards.open(message, min(now+15min, webhook 到期-10s))
    IC-->>AD: {id: outTrackId, view: menu rev 0}
    AD->>CD: sendCard(message, id, view)
    CD->>API: POST /v1.0/oauth2/accessToken（缓存到 expireIn-60s，并发合流）
    CD->>API: POST /v1.0/card/instances/createAndDeliver（openSpaceId 区分 IM_ROBOT/IM_GROUP）
    API-->>CD: success + deliverResults[0].success
    alt 投放未确认
        AD->>IC: cards.remove(id)
        AD->>GW: sessionWebhook 回文字菜单 menuFallback
    end
    Note over GW: 用户点按钮/填表单
    GW->>AD: TOPIC_CARD actionCallback（outTrackId, userId, corpId, content.cardPrivateData.params）
    AD->>IC: cards.act(id, 校验发起人+corpId+space 一致+白名单, params)
    Note over IC: 状态机 menu → form → submitted / expired，revision+1
    AD-->>GW: socketCallBackResponse + cardData（渲染新视图）
    opt step=submitted 且有 intake
        AD->>HD: handle(id 为 card:outTrackId:revision，带 intake 与 text=标的+问题，writeProgress=cards.progress，reply)
        HD->>CS: consult(...) 同一套单轮流程
        CS-->>HD: 答复
        HD->>CD: update(outTrackId, view) 进度与终态
        HD->>GW: sessionWebhook 发送答复正文
    end
```

卡片状态机的几条硬规则（[intake-cards.ts:86-116](../src/im/intake-cards.ts#L86-L116)）：

- 回调携带的 `revision` 与当前不一致 → 只回当前视图，不重复提交（幂等）。
- 过期（`until <= now`）→ 切 `expired`，拒绝提交；卡片寿命被 `min(15min, webhook-10s)` 夹住，因为答复仍要靠同一条 sessionWebhook 发出去。
- `reuse`（"再问这只"）只在私聊且标的名匹配安全字符集时保留，群聊不回显表单内容。
- `matches` 里同时校验 `userId`/`corpId`/`spaceId` 与原发起人一致，防止他人点动别人的卡片。

### 2.4 进度卡片为什么不会刷屏

`trackProgress`（[progress.ts:27-134](../src/im/progress.ts#L27-L134)）只消费审计事件，不看模型输出：

- 文案变化才发；无变化最长 30s 发一次（只为刷新"已用 X 秒"）。
- 并发查询合流：`changed()` 排到 `max(last+5s, now+350ms)`，一批并行取证只发一次。
- 连续两次写失败或首次创建失败 → `stop()`，正文照发不误（"卡片刷新失败不影响答复"）。
- 纯文字提问时，第一张卡是"进度卡"而非菜单卡，由 `sendCard.textProgress(message)` 用一个新 `outTrackId` 创建（[index.ts:134-136](../src/adapters/dingtalk/index.ts#L134-L136)、[cards.ts:100-108](../src/adapters/dingtalk/cards.ts#L100-L108)）；**只有企业内成员（`internal`）且能取到 `staffId`/`corpId` 时才有进度卡**。

---

## 3. Session 与上下文管理

### 3.1 五层状态一览

| # | 状态 | 存放位置 / 键 | 生命周期 | 内容 |
| --- | --- | --- | --- | --- |
| 1 | Pi Agent 会话 | **内存**，`SessionManager.inMemory(ROOT)`（[consult.ts:62](../src/agent/consult.ts#L62)） | **一次咨询**，`host.dispose()` 即销毁 | system prompt（`.pi/SYSTEM.md`）+ 本轮 payload + 工具往返 |
| 2 | 单轮业务状态 | `createShiExtension` 闭包（[extension.ts:86-107](../src/agent/extension.ts#L86-L107)） | 同上 | `plan`、`rows`(证据表)、`known`(已核定代码)、`calculations`、`notes` 草稿、`answer`、`partial`、`repairing`、`submitted` |
| 3 | IM 会话引用 | `state/sessions/dingtalk/<sha256([platform, clientId, chatId, senderId])>.json` | 持久，滚动保留 **35 轮** | `{ids, at, codes, user≤1800 字, answer≤5400 字}`，新轮置顶 |
| 4 | 咨询笔记 | `state/sessions/consultations/<sha256(scope)>.json` | 持久，每 scope 最多 **20 个标的** | `facts`（逐字引用用户原话）、`hypotheses`（标注 unconfirmed）、`pendingQuestion`、`revision` |
| 5 | 单轮审计 | `_workspace/runs/<run-id>/` → 完成后整目录进 `archive/` | 归档 30 天后清理 | `summary.json`（来源/耗时/咨询结论/送达）+ `audit.jsonl`（事件流，≤400 条） |
| — | 进程内瞬态 | `pending` 队列、`seen` 去重表、`cards` 卡片表、`trackProgress` 节流、`ModelRuntime` 缓存 | **子进程存活期** | 见 §3.5 |

其中 `scope = scopeKey([platform, accountId, chatId, senderId])`（[handler.ts:57-70](../src/im/handler.ts#L57-L70)）；钉钉没有传 `storageScope`，所以第 3、4 层用的是同一个键 —— 也就是说**咨询笔记同样按"平台 + 应用 + 会话 + 发送人"隔离**，不同群、不同人互不污染。

### 3.2 跨轮上下文只有两条通道

Pi 会话每轮重建，模型本身**没有**跨轮记忆。能让上一轮影响这一轮的只有：

1. **`prior` 前文摘要**（[handler.ts:110-115](../src/im/handler.ts#L110-L115)）
   - `intake`（卡片提交）→ 不注入；
   - `replyToId` → 取对应轮；**钉钉适配器从不设置 `replyToId`**，此分支在钉钉不可达；
   - 私聊 → 取数组首条即最近一轮，且要求 `now - at < 48h`；
   - 群聊 → 不注入。
   注入形式是 payload 里的 `前一轮可引用的会话资料: {codes, user, answer}`，只是**可读资料**，不是已核验证据。
2. **咨询笔记的 `facts` / `hypotheses` / `pendingQuestion`**
   - 由 `tunmeng_plan` 在取证结果尾部带出（[extension.ts:187-189](../src/agent/extension.ts#L187-L189)），并冠以 `CONSULTATION_CONTEXT` 声明："facts 仅为用户原话或题设，不是已核验行情；动机假设尚未确认；旧行情与旧操作请求不构成本轮证据或授权"。

写入侧的约束：

- 只有 `answered === true` **且**回复 `status === "sent"` 才落盘（[handler.ts:120-124](../src/im/handler.ts#L120-L124)）；部分送达/失败的轮次不会污染上下文。
- `response.commit()` 里还有一道：`partial` 的答复不写笔记（[extension.ts:330](../src/agent/extension.ts#L330)）。
- 笔记是"模型提议 + 程序验来源"：`facts.quote` 必须逐字出现在本轮用户消息里，`hypotheses` 的工具证据必须能在本轮 `evidence` 中找到（[notes.ts:43-75](../src/agent/notes.ts#L43-L75)）；`pendingQuestion` 只有真出现在最终答复文本中才保留（[notes.ts:97](../src/agent/notes.ts#L97)）。
- 写文件用 `Lock("sessions/consultation-records/<digest>")` + 临时文件原子替换（[storage.ts:30-41](../src/core/storage.ts#L30-L41)，Windows 上 `EPERM/EACCES/EBUSY` 重试 7 次共 630ms）。

### 3.3 同一会话的串行队列

`pending` Map 以 `scopeKey` 为键把消息串成链（[handler.ts:62, 139-142](../src/im/handler.ts#L139-L142)）：

```
next = (上一轮 ?? resolved).catch(()=>{}).then(handle)
```

- 上一轮抛错不会卡死队列（`catch` 吞掉）。
- 排队状态通过 `trackProgress(..., queued=Boolean(before))` 显示成"排队中"。
- 队列的 `release` 只在自己的 `next` 仍是队尾时删除，避免误删后入队的任务。
- **注意**：`return next.then(() => finalUpdate)` 会把"最后一次卡片更新"算进本轮 Promise；但 `audit.finish` 与答复发送在此之前已完成，下一条消息在 `next` resolve 后即可开跑。

### 3.4 每轮预算怎么算

时间预算是**逐层收紧**的，钉钉侧最硬的那条线来自平台的 webhook 有效期：

| 约束 | 数值 | 位置 |
| --- | --- | --- |
| 回复硬截点 | `consultUntil = sessionWebhookExpiredTime - 10s` | [index.ts:133](../src/adapters/dingtalk/index.ts#L133) |
| 单轮咨询总预算 | `min(consultUntil - now, 240s)` | [consult.ts:147](../src/agent/consult.ts#L147) |
| 补修轮预算 | 剩余时间内最多 35s | [consult.ts:176](../src/agent/consult.ts#L176) |
| 单条 westock 查询 | 25s（K线/财报/研报可到 30-35s） | [cli.ts:89](../src/agent/market/cli.ts#L89) |
| 并发行情读 | 最多 6 路 | [reader.ts:23-35](../src/agent/market/reader.ts#L23-L35) |
| 单轮查询额度 | 最多 90 次 | [reader.ts:57](../src/agent/market/reader.ts#L57) |
| 分段发送 | 每段 ≤3200 字，每段最多 10s | [index.ts:69-78](../src/adapters/dingtalk/index.ts#L69-L78) |

超时即 `session.abort()` + `ConsultationError("timeout")`，最终 `outcome: "timeout"`；如果模型未 `submit` 但已取到证据，`finishPartial()` 会渲染一版"已核实资料 + 仍需确认"的兜底答复（[extension.ts:313-323](../src/agent/extension.ts#L313-L323)）。

### 3.5 子进程重启的代价

`seen`、`cards`、`pending`、`trackProgress` 的节流状态都是**子进程内存**，被看门狗杀掉重启后：

- 未点完的菜单卡片变"孤儿"：后续回传 `cards.act` 找不到 `outTrackId` → 只 ACK、不响应，用户需重发「菜单」。
- 去重表清空：平台重投的老消息可能被当新消息再处理一次（受 webhook 是否过期天然兜底）。
- 已排队但未完成的会话：钉钉侧因 ACK 已发，不会重投，用户需重问。

`ModelRuntime` 也在同一进程缓存，重启后第一次咨询需重新加载模型配置。

### 3.6 其他入口的差异（对照）

| 入口 | 审计来源字段 | Pi 会话 | 上下文来源 | 代码 |
| --- | --- | --- | --- | --- |
| 钉钉 | `dingtalk` | 每轮 inMemory | §3.2 两条通道 | [index.ts](../src/adapters/dingtalk/index.ts) |
| 飞书 | `feishu` | 同上 | 同上，另支持 `replyToId` 引用回复、图片/文档附件 | [adapters/feishu/index.ts](../src/adapters/feishu/index.ts) |
| Pi 终端 `npm run shi` | `terminal` | Pi 原生落盘会话（`--session-dir state/sessions/terminal`） | 会话分支里的 `shi-confirmed-turn` 自定义条目（[shi-cli.ts:28-35](../.pi/extensions/shi-cli.ts#L28-L35)），`scope = "terminal:" + sessionId` | [shi-cli.ts](../.pi/extensions/shi-cli.ts) |
| `npm run consult` | `cli` | 每轮 inMemory | 无历史 | [main.ts:10-30](../src/main.ts#L10-L30) |

四个入口共用同一个 `consult()`、同一份 `.pi/SYSTEM.md`、同一套 16 个工具与校验器 —— 差异只在"怎么进来"和"怎么出去"。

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

- `summary.consultation` 与 `summary.delivery` 分开记：`answered + partial` 表示答复已生成并核验，但平台只确认发出部分分段；`timeout + delivered` 表示撞到时间上限但兜底回复已送达。
- IM 轮次的原消息 ID 以 SHA-256 形式存在 `summary.messageHash`（[consult-runs.ts:60](../src/core/consult-runs.ts#L60)），可从钉钉消息 ID 反查。
- 残留轮次（进程崩溃导致没 finish 的）由 `npm run logs:gc` 在**原进程已退出且 24h 未更新**后标为 `interrupted` 并归档，同时清理完成超 30 天的归档（[consult-runs.ts:120-157](../src/core/consult-runs.ts#L120-L157)）。
- 日志只存结构化元数据（工具名、耗时、错误分类、附件计数），**不落 prompt、工具入参原文与模型输出**。

## 5. 已知边界

1. **回复时效由平台决定**：`sessionWebhookExpiredTime` 一到就发不出去，长咨询只能重问；`/consult` 深度分析更容易撞线。
2. **钉钉无附件与引用回复**：`parseMessage` 只认 `msgtype === "text"`，`loadAttachments` 与 `replyToId` 在钉钉路径均未提供；图片/文档能力只有飞书有。
3. **群聊不带前文**：每条群消息需自带标的。
4. **进度卡依赖企业内身份**：`chatbotCorpId === senderCorpId` 且能拿到 `staffId`，否则退化为纯文字答复。
5. **卡片模板未配置即全走文字**：`card_template_id` 为空时 `sendCard` 不创建，`/menu` 直接回文字菜单，也没有进度卡。
6. **`frozen`（回到当时信息）在独立模式不可用**：没有已校验的冻结证据源，`tunmeng_plan` 会直接给出"无法按当日可知信息完成判断"（[extension.ts:114, 169-172](../src/agent/extension.ts#L169-L172)）。
7. **一次补修、一次提交**：`submitted` 置位后同轮再调 `tunmeng_submit` 会被拒（[extension.ts:242-244](../src/agent/extension.ts#L242-L244)），补修机会全局只有一次。
8. **`normalizeCode` 不猜交易所**：裸 6 位数字代码会被拒，必须先 `tunmeng_market_search`。
