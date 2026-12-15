# 钉钉咨询卡片部署

用户在私聊中发送「菜单」、`/menu` 或「咨询菜单」，群里需 @ Shi。点开任一入口，在表单里填写股票或 ETF 的名称或代码。提交后答复在原会话发送。私聊支持「再问这只」，点选下一个问题直接发起新咨询。仅复用本卡片上一次提交的简短名称或代码，不沿用补充说明。换股票可发送「菜单」。[离线预览](shi-card-preview.html)使用相同的交互逻辑，不会发送真实咨询。群聊中的卡片由打开菜单的成员操作，答复发到群里。

## 发布模板

1. 在企业内部应用的「权限管理」中为运行 Shi 的应用开通「互动卡片实例写权限」`Card.Instance.Write`，发布应用版本。
2. 在钉钉卡片平台新建消息卡片，场景选「普通卡片」，关联同一个应用。进入搭建器，在右上角菜单选择「导入卡片模板」，导入 [`shi-dingtalk-card.json`](shi-dingtalk-card.json)。这是从钉钉搭建器导出的可复用模板。预览确认后发布。[钉钉卡片平台](https://open-dev.dingtalk.com/fe/card) · [Stream 卡片说明](https://open-dingtalk.github.io/developerpedia/docs/learn/card/intro/)
3. 将发布后的模板 ID 填入项目 `config.json` 的 `dingtalk.card_template_id`，使用现有的钉钉应用凭据重启 `npm run bot -- dingtalk`。卡片创建时会由 Shi 指定 `callbackType: STREAM`。[官方 Stream 卡片示例](https://open-dingtalk.github.io/developerpedia/docs/explore/tutorials/stream/bot/go/card-callback/)

## 等待答复

在[离线预览](shi-card-preview.html)中选「查日程」，可以加速查看超过一分钟时的提醒。勾选「模拟前一个问题还在处理」可体验排队。暂停、继续和下一步只用于演示。修改文案后在项目根目录运行 `node docs/build-card-preview.mjs` 重新生成预览。

提交后立即显示「已收到」。约 3 秒后，Shi 在原卡片上显示当前阶段和已用时间。若同一人在当前会话还有问题待处理，约 1 秒后显示「排队中」。直接发来的文字咨询通常从第 2 秒起用一张只读卡片显示进度。帮助、健康检查和菜单命令不触发进度。

状态来自实际咨询事件。只有查询返回可用数据才显示「已查到」。连续变化会合并，处理中两次刷新至少间隔 5 秒。没有新进展时约 30 秒刷新一次用时。完整答复发送成功后显示「已回复」。超时、部分送达和发送未确认有各自的提示。时间包含排队阶段。

服务沿用 V3 模板的 `submitted` 布局，以原 `outTrackId` 和完整的 `cardData.cardParamMap` 调用 `PUT /v1.0/card/instances`，详见[钉钉官方 SDK 的卡片更新实现](https://github.com/open-dingtalk/dingtalk-stream-sdk-python/blob/main/dingtalk_stream/card_replier.py)。当进度卡投放未确认时不重复投放。进度更新失败不拦截正文发送。日志中可用「进度卡片已更新」核实接口响应，无法据此断定手机已经显示。

## 模板变量和布局

以下均为字符串类型的普通变量。在搭建器中把文本、占位符和显示条件绑定到对应变量。

| 变量 | 用途 | 菜单预览值 |
| --- | --- | --- |
| `shi_step` | 当前区域 | `menu` |
| `shi_revision` | 回传给 Shi 的页面版本 | `0` |
| `shi_title` | 顶部标题 | `Shi · 你想了解什么？` |
| `shi_hint` | 标题下说明 | `点开后，告诉我股票名或代码` |
| `shi_subject_example` | 标的输入框占位符 | 空 |
| `shi_question_example` | 补充问题输入框占位符 | 空 |
| `shi_error` | 名称或代码下方的校验提示 | 空 |
| `shi_submit` | 当前问题的提交按钮文案 | 提交 |
| `shi_again` | 值为 `1` 时显示「再问这只」 | 0 |

双列按钮用短标签，点开后显示完整问题。例如「找原因」打开「为什么涨跌」。窄屏设计按两个等宽按钮、每个约三个汉字预留空间。离线预览采用 244 像素卡宽模拟聊天气泡，真机仍需检查系统字号和左右留白。标题和说明始终显示。`shi_step == 'menu'` 时显示分类按钮，可按两列排列。`shi_step == 'form'` 时显示两个输入框、提交按钮和返回按钮。`submitted` 按 shi_again 决定是否提供追问，`expired` 只显示过期提示。表单区内 `shi_error` 非空时显示为错误提示。

在卡片中配置两个字符串本地变量 `subject` 和 `question`，初始为空。将输入框「股票 / ETF 名称或代码」的值写入 `subject`，将「补充问题（选填）」的值写入 `question`。标的必填，上限 80 字，补充问题上限 400 字。按钮通过「回传请求」携带下表参数。`revision` 使用普通变量 `shi_revision` 当前值，`subject` 和 `question` 使用对应本地变量当前值。其余参数为表中的固定字符串。搭建器预览时可用 `shi_step = form`、`shi_revision = 1` 和示例占位符检查表单布局。[钉钉本地变量及回传配置](https://dingtalk.apifox.cn/doc-3596107)

| 按钮 | `move` | `topic` | 其余回传参数 |
| --- | --- | --- | --- |
| 查行情 | `choose` | `quote` | `revision` |
| 找原因 | `choose` | `drawdown` | `revision` |
| 能买吗 | `choose` | `timing` | `revision` |
| 还拿吗 | `choose` | `hold` | `revision` |
| 贵不贵 | `choose` | `valuation` | `revision` |
| 看分红 | `choose` | `income` | `revision` |
| 查日程 | `choose` | `catalyst` | `revision` |
| 选ETF | `choose` | `etf` | `revision` |
| 再问这只 | `again` | | `revision` |
| 返回 | `back` | | `revision` |
| 按问题提交 | `submit` | | `revision`、`subject`、`question` |

## 钉钉客户端点验

1. 用 `npm run bot -- dingtalk status` 确认连接状态为 `connected`。从白名单私聊发送 `/health` 验证文本收发。
2. 发送 `/menu`，选择「查行情」，填写 `sh600519` 后提交。确认同一张卡片切换到表单再显示「已收到」，并在当前会话收到带行情时点的回答。
3. 再发送 `/menu`，选择「贵不贵」，填写 `hk00700` 和「与同行相比贵吗？」，确认返回估值相关答复。点「返回」可重选，留空提交应提示填写标的。
4. 私聊提交后点击「再问这只」，确认标题显示刚才的名称或代码。点击「还拿吗」，应直接提交，不带上次的问题。
5. 若配置了测试群，@ Shi 发 `/menu` 后由原发起人提交，确认回复发到该群。其他成员点击时不会提交该咨询。重复点击提交按钮只生成一次咨询。
6. 在咨询尚未结束时发送一句文字追问。检查新问题显示排队，轮到它时同一张进度卡继续更新。两条答复各发一次。提交后立刻点「再问这只」，确认原问题的进度不会把新菜单覆盖。

若收到文字菜单，核对模板 ID、应用关联、发布状态和实例写权限。卡片需由当前企业成员发起，服务依据消息中的员工 ID 和企业 ID 核对点击人。卡片有效期最长 15 分钟，受原消息会话回复有效期约束。服务重启后可发 `/menu` 重新打开。

验证回调和咨询交付时，可在本轮 `audit.jsonl` 里查 `intake_submitted`。此事件只有分类，标的和问题不会写入日志。答复结果见同轮的 `summary.json`。
