import assert from "node:assert/strict";
import test from "node:test";
import { createShiExtension, type ConsultRequest } from "../src/agent/extension.ts";
import { movementPlan, quickMovementPlan, venue, type Plan } from "../src/agent/routes.ts";
import { comparisonTool, minuteComparison, parseMinutes } from "../src/agent/movement.ts";
import { indexedEvidence, verifyReply, type Reply } from "../src/agent/structured-reply.ts";
import { verifiedTimeline } from "../src/agent/reply/movement.ts";
import { day, stock, peer, quotes, news, minutes, flow, frozenMarket } from "./fixtures/movement.ts";
import type { ConsultEvent, ConsultRun } from "../src/core/consult-runs.ts";

const text = "今天广合科技为什么先跌后涨";
const codes = [stock, peer];
const proposal: Plan = { time: "current", kind: "decision", scenes: ["valuation", "timing"], codes: [stock], benchmarks: [peer] };
const plan = movementPlan(proposal, text, day);
const q = indexedEvidence({ tool: "tunmeng_market_quotes", codes, text: quotes }, "E1").rows;
const n = indexedEvidence({ tool: "tunmeng_news", codes: [stock], text: news }, "E2").rows;
const f = indexedEvidence({ tool: "tunmeng_capital", codes: [stock], text: flow }, "E3").rows;
const parsed = (raw = minutes, until = "15:00") => parseMinutes(raw, codes, day, until);
const report = minuteComparison(plan, day, q, parsed());
const points = indexedEvidence({ tool: comparisonTool, codes, period: "m1", text: report.text }, "E4").rows;
const rows = new Map([...q, ...n, ...f, ...points].map(r => [r.id, r]));
const ref = (row: string, field = "minute_pct") => ({ row, field });
const point = (code: string, at: string) => ref(points.find(r => r.code === code && r.time?.endsWith(at))!.id);

test("文字和卡片统一选 D，保留混合交易、纯查数据、非价格和历史问题的边界", () => {
	assert.equal(plan.movement, "today");
	assert.equal(plan.kind, "direct");
	assert.deepEqual(plan.scenes, ["drawdown"]);
	assert.equal(venue("pt02101284"), "hs");
	assert.equal(venue("sw1_pt01801080"), "hs");
	for (const question of ["广合科技冲高回落", "今天为什么大涨", "为何午后跳水", "今天下跌的原因，不要买卖建议"]) {
		assert.equal(movementPlan(proposal, question, day).movement, "today", question);
	}
	for (const question of ["这波为什么跌", "最近为什么没跑赢大盘", "复盘近五天走势"]) {
		assert.equal(movementPlan(proposal, question, day).movement, "recent", question);
	}
	for (const question of ["今天为什么跌，现在能买吗", "今天涨了还拿吗，怎么看", "今天为什么先跌后涨，要不要加仓"]) {
		const move = movementPlan({ ...proposal, kind: "direct", scenes: [] }, question, day);
		assert.equal(move.kind, "decision");
		assert.equal(move.compare, "today");
		assert.ok(move.scenes.includes("timing") && !move.movement);
	}
	assert.equal(movementPlan(proposal, "为什么公司利润下跌", day).movement, undefined);
	assert.equal(movementPlan(proposal, "今天涨了多少", day).kind, "direct");
	assert.equal(movementPlan(proposal, "今天涨了多少", day).movement, undefined);
	assert.equal(movementPlan(proposal, "", day, "today").movement, "today");
	assert.equal(movementPlan({ ...proposal, time: "frozen" }, text, day).movement, undefined);
	assert.throws(() => movementPlan({ ...proposal, window: { start: "2026-12-17" } }, text, day), /截至/);
});

test("广合科技和 PCB 分钟末按各自昨收计算，快照高点不会移植到分钟线", () => {
	assert.equal(parsed().get(stock)?.size, 241);
	assert.equal(parsed().get(peer)?.size, 241);
	assert.equal(points.length, 10);
	assert.deepEqual(report.issues, []);
	assert.equal(report.turns.get(stock), "10:50");
	for (const code of codes) assert.equal(rows.get(point(code, "10:50").row)?.cells.phase, "首次分钟末翻红");
	assert.equal(rows.get(point(stock, "09:48").row)?.cells.low, "81.8");
	assert.equal(rows.get(point(stock, "13:04").row)?.cells.high, "89.25");
	const preset = verifiedTimeline(plan, rows, day)!;
	assert.deepEqual(preset.issues, []);
	const body = preset.analysis.map(s => s.text).join(" ");
	assert.match(body, /同步翻红.*09:48.*81\.8 元.*10:50.*13:04.*5\.45%.*1\.75%/);
	assert.doesNotMatch(body, /收盘|89\.3|97%/);
	assert.match(body, /13:00:54/);
	const morning = minuteComparison(plan, day, q, parsed(minutes, "11:30"));
	const early = indexedEvidence({ tool: comparisonTool, codes, period: "m1", text: morning.text }, "E4").rows;
	const earlyRows = new Map([...q, ...n, ...early].map(r => [r.id, r]));
	const excerpt = verifiedTimeline(plan, earlyRows, day, text, "11:30")!;
	assert.doesNotMatch(excerpt.analysis.map(s => s.text).join(" "), /13:00|午后|目标价/);
});

test("分时缺口、冲突的重复记录、越界时间、缺昨收、错日期和缺基准均不补值", () => {
	const missing = minutes.split("\n").filter(l => !l.includes("10:49:00") && !l.includes("pt02101284 | 2026-12-16 13:04")).join("\n");
	const clipped = minuteComparison(plan, day, q, parsed(missing));
	assert.equal(clipped.turns.size, 0);
	assert.doesNotMatch(clipped.text, /首次分钟末|pt02101284 .*13:04/);
	assert.match(clipped.issues.join(), /缺口.*无法对齐/);
	assert.equal(parsed(minutes, "10:49").get(stock)?.size, 80);
	assert.equal(parsed(minutes, "09:29").size, 0);
	const conflict = minutes + "\n| sz001389 | 2026-12-16 10:50:00 | 84 | 83 | 84 | 0 |";
	assert.equal(parsed(conflict).get(stock)?.has("10:50"), false);
	assert.equal(minuteComparison(plan, day, [], parsed()).text, "");
	assert.equal(minuteComparison(plan, day, q.map(r => ({ ...r, date: "2026-12-15" })), parsed()).text, "");
	assert.equal(parsed(minutes.replaceAll(day, "2026-12-15")).size, 0);
	assert.match(minuteComparison(plan, day, q.slice(0, 1), parsed()).issues.join(), /无同分钟基准/);
});

test("标题与正文都校验盘中证据、消息先后和资金口径，不用晚发消息作解释", () => {
	const own = point(stock, "10:50"), other = point(peer, "10:50"), after = point(stock, "13:04");
	const article = ref("E2.1", "title"), snapshot = ref("E1.1", "change_percent");
	const check = (section: NonNullable<Reply["analysis"]>[number]["section"], text: string, evidence: typeof own[]) =>
		verifyReply({ analysis: [{ section, text, evidence }] }, rows, plan, day);
	for (const result of [
		check("结论", "被板块回暖拉了回来。", [own, other]),
		check("结论", "个股和板块同步翻红。", [own, point(peer, "09:48")]),
		check("走势", "盘中先跌后涨。", [snapshot]),
		check("走势", "当日收涨 {{1}}。", [snapshot]),
		check("理由", "可能受研报影响。", [own, other, article]),
		check("结论", "可能受研报影响。", [after, article]),
		check("风险", "这份报道晚于翻红，无法解释此前走势。", [own, ref("E2.2", "title")]),
		check("代价", "继续等待可能踏空。", [own]),
		check("理由", "午后买盘涌入。", [after, point(peer, "13:04"), ref("E3.1", "MainNetFlow")]),
		check("风险", "相关报道在午后才发布，无法解释此前的翻红。", [own, other]),
		check("风险", "主力净流入无法证明具体买盘。", [own]),
		check("走势", "{{时刻1}} 个股上涨。", [snapshot]),
	]) assert.equal(result.analysis.length, 0, JSON.stringify(result.analysis));
	const accepted = check("风险", "这份报道在 {{时刻1}} 才发布，无法解释此前的翻红。", [article, own]);
	assert.match(accepted.analysis[0].text, /13:00:54/);
	assert.match(check("走势", "{{指标1}}。", [ref("E3.1", "MainNetFlow")]).analysis[0].text, /当日主力资金净流入 936\.22 万元/);
	assert.match(check("走势", "{{指标1}}。", [ref("E3.2", "MainNetFlow")]).analysis[0].text, /当日主力资金净流出 7904\.34 万元/);
});

test("先涨后跌能对称识别，板块没有同分钟翻绿时不会写成同步", () => {
	const other = parsed();
	for (const [code, series] of other) {
		const prev = code === stock ? 84.55 : 1916.48;
		for (const bar of series.values()) {
			const mirror = (v: number) => 2 * prev - v;
			[bar.low, bar.high, bar.last] = [mirror(bar.high), mirror(bar.low), mirror(bar.last)];
		}
	}
	const check = () => {
		const inverse = minuteComparison(plan, day, q, other);
		const m = indexedEvidence({ tool: comparisonTool, codes, period: "m1", text: inverse.text }, "E4").rows;
		const reversed = new Map([...q, ...m].map(r => [r.id, r]));
		return verifiedTimeline(plan, reversed, day)!.analysis.map(a => a.text).join(" ");
	};
	assert.match(check(), /同步翻绿.*一度涨到.*下跌 \*\*5\.45%/);
	other.get(peer)!.get("10:50")!.last = 1917;
	assert.doesNotMatch(check(), /同步翻绿|同时翻绿/);
});

type Tool = { name: string; execute(id: string, params: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
function session(options: Partial<ConsultRequest> = {}) {
	let baseline = 0;
	const events: ConsultEvent[] = [];
	const audit: ConsultRun = { id: "movement", record(event) { events.push(event); }, finish() {}, setOutcome() {} };
	const turn = createShiExtension({ text, scope: "test-movement", time: Date.parse(day + "T07:20:00Z"), ...options },
		{ async readPublished() { baseline++; return undefined; } }, audit);
	const tools = new Map<string, Tool>();
	turn.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
	const execute = (name: string, params: object = {}) => tools.get(name)!.execute("id", params);
	return { turn, events, execute, get baseline() { return baseline; } };
}

// IM incident replay. The index deliberately lags the stock. The latest
// shared minute is neither a turning point nor the last equity observation.
function meigeMarket() {
	const market = frozenMarket();
	Object.assign(market.tables, {
		tunmeng_market_search: "| code | name |\n| --- | --- |\n| sz002881 | 美格智能 |\n| hk03268 | 美格智能 |\n| sz399001 | 深证成指 |",
		tunmeng_market_quotes: [
			"| code | name | time | price | prev_close | change_percent | volume_ratio |",
			"| --- | --- | --- | --- | --- | --- | --- |",
			"| sz002881 | 美格智能 | 2026-12-16 | 40.91 | 43.05 | -4.97 | 3.2 |",
			"| sz399001 | 深证成指 | 2026-12-16 | 10500 | 10000 | 5 | 1 |",
		].join("\n"),
		tunmeng_movement_compare: [
			"| code | date | last | low | high | change_pct |",
			"| --- | --- | --- | --- | --- | --- |",
			"| sz002881 | 2026-12-16 10:49:00 | 43.05 | 43 | 43.13 | 97 |",
			"| sz002881 | 2026-12-16 10:50:00 | 41 | 40.95 | 41.1 | 97 |",
			"| sz399001 | 2026-12-16 10:50:00 | 9990 | 9980 | 9992 | 97 |",
			"| sz002881 | 2026-12-16 10:51:00 | 40.91 | 40.85 | 40.94 | 97 |",
		].join("\n"),
		tunmeng_news: "| time | title |\n| --- | --- |\n| 2026-12-16 10:52:16 | 美格智能-4.99% 高位放量回调，短线获利盘集中兑现 |",
	});
	return market;
}

test("美格智能 IM D1 股价加跌因、重复追问和倒装句用相同的已核实摘要，指数滞后时取最新共同分钟", async t => {
	const m = meigeMarket();
	t.after(m.restore);
	let prior = { user: "这家公司主要做什么？港股呢？", subjectName: "美格智能", answer: "美格智能（03268.HK）", codes: ["hk03268"] };
	for (const text of ["美格智能当前股价？今日下跌原因", "美格智能今日下跌原因", "为什么今天美格智能跌了？",
		"今天为什么跌的是美格智能？", "看下美格智能的最新股价，怎么跌了", "今天它怎么跌了？", "今日下跌原因",
		"美格智能现价是多少？今天怎么跌这么多", "美格智能当前的股价如何？今日下跌原因"]) {
		m.calls.length = 0;
		const s = session({ text, prior });
		await s.turn.tryFollowup(AbortSignal.timeout(2500));
		const r = s.turn.finish();
		assert.ok(r.answered && !r.partial, text + " " + r.text);
		assert.deepEqual(r.codes, ["sz002881"]);
		assert.match(r.text, /^### 美格智能（A股）.*40\.91 元.*下跌 4\.97%/);
		assert.match(r.text, /10:50.*下跌 4\.76%.*深证成指下跌 0\.1%.*跑输 4\.66 个百分点/);
		assert.match(r.text, /量比.*3\.2/);
		assert.match(r.text, /10:52.*获利回吐.*无法确认/);
		assert.doesNotMatch(r.text, /97% 高位|97%.*97%|K 线|listedDate|WeStock|HS ·|收盘|利润兑现导致|深证成指上涨/);
		assert.equal(m.calls.filter(c => c === comparisonTool).length, 1);
		assert.ok(!m.calls.some(c => ["finance", "tunmeng_market"].includes(c)));
		const repeat = prior.codes[0] === "sz002881";
		assert.equal(m.calls.includes("profile"), repeat);
		assert.equal(m.calls.includes("kline"), repeat);
		assert.equal(s.baseline, 0);
		assert.equal(s.turn.repairLimitMs, 8000);
		prior = { user: text, subjectName: r.subjectName!, answer: r.text, codes: r.codes };
	}
});

test("美格智能 D1 只在证据覆盖的范围内回答，不拼接异时点，不使用未来报道或休市旧价", async t => {
	const m = meigeMarket();
	t.after(m.restore);
	const read = async () => {
		const s = session({ text: "美格智能今日下跌原因", time: Date.parse(day + "T02:52:10Z") });
		await s.turn.tryFollowup(AbortSignal.timeout(2500));
		return s.turn.finish();
	};
	m.tables.tunmeng_movement_compare = m.tables.tunmeng_movement_compare.replace("10:50:00 | 9990", "10:48:00 | 9990");
	const unmatched = await read();
	assert.ok(unmatched.partial);
	assert.match(unmatched.text, /40\.91 元[\s\S]*缺少同一分钟/);
	assert.doesNotMatch(unmatched.text, /跑输|获利|97% 高位|深证成指/);
	m.tables.trade_calendar = m.tables.trade_calendar.replace("是", "否");
	const closed = await read();
	assert.match(closed.text, /休市/);
	assert.doesNotMatch(closed.text, /40\.91|获利|跑输/);
	m.tables.trade_calendar = m.tables.trade_calendar.replace("否", "是");
	m.tables.tunmeng_market_quotes = m.tables.tunmeng_market_quotes.replaceAll(day, "2026-12-15");
	const stale = await read();
	assert.match(stale.text, /未取得.*报价/);
	assert.doesNotMatch(stale.text, /40\.91|4\.97%|获利|跑输/);
});

test("美格智能 D1 快答不截断混合问题、深度分析、历史或指定基准，模型交付失败仍用已有证据", async t => {
	const m = meigeMarket();
	t.after(m.restore);
	for (const text of ["美格智能今天为什么跌，还能买吗？", "美格智能今日下跌原因和板块表现", "美格智能昨天为什么跌",
		"美格智能今天为什么先涨后跌", "美格智能今日下跌原因，详细列出所有依据", "美格智能今日下跌原因，跟深证成指比呢？",
		"美格智能近期为什么跌", "美格智能今日下跌原因和公告有关吗？", "美格智能今天跌了多少？", "美格智能今天为什么跌，还会跌吗？"]) {
		assert.equal(quickMovementPlan("sz002881", "美格智能", text, day), undefined, text);
	}
	const s = session({ text: "美格智能今日下跌原因", deep: true });
	await s.turn.tryFollowup(AbortSignal.timeout(2500));
	assert.ok(!s.turn.answered);
	const res = await s.execute("tunmeng_plan", { ...proposal, codes: ["sz002881"], benchmarks: [] });
	assert.ok(!res.isError, res.content[0].text);
	const count = m.calls.length;
	assert.ok((await s.execute("tunmeng_submit", { structured: { analysis: [
		{ section: "结论", text: "获利盘砸盘导致暴跌。", evidence: [ref("不存在", "price")] },
	] } })).isError);
	s.turn.beginRepair();
	s.turn.finishPartial();
	const answer = s.turn.finish();
	assert.ok(answer.partial);
	assert.match(answer.text, /40\.91 元[\s\S]*跑输 4\.66 个百分点/);
	assert.doesNotMatch(answer.text, /砸盘导致|K 线涨跌幅|HS ·|高位放量回调/);
	assert.equal(m.calls.length, count);
});

test("D2 和 D3 无有效模型交付时分别保留核实时间线和同日区间对照", async t => {
	const m = frozenMarket();
	t.after(m.restore);
	const d2 = session();
	await d2.execute("tunmeng_market_search", { keyword: "广合科技" });
	await d2.execute("tunmeng_plan", proposal);
	d2.turn.finishPartial();
	assert.match(d2.turn.finish().text, /同步翻红[\s\S]*09:48[\s\S]*10:50/);
	m.tables.kline = "| code | date | change_pct |\n| --- | --- | --- |\n| sz001389 | 2026-12-15 | -3 |\n| pt02101284 | 2026-12-15 | -1 |\n| pt02101284 | 2026-12-16 | 8 |";
	const d3 = session({ text: "最近为何跑输 " + codes.join(" ") });
	await d3.execute("tunmeng_plan", proposal);
	d3.turn.finishPartial();
	assert.match(d3.turn.finish().text, /2026-12-15.*下跌 3%.*同日下跌 1%/);
	assert.doesNotMatch(d3.turn.finish().text, /8%|分时|翻红|K 线涨跌幅/);
});

test("内层 Pi 复用 D 工具和证据行，直接文字与卡片得到同一回放，详细依据按需展开", async t => {
	const market = frozenMarket();
	t.after(market.restore);
	for (const card of [false, true]) {
		const s = session(card ? { intake: { topic: "drawdown", subject: "广合科技" }, text: text + "，列出全部依据" } : {});
		assert.ok((await s.execute(comparisonTool)).isError);
		await s.execute("tunmeng_market_search", { keyword: "广合科技" });
		const res = await s.execute("tunmeng_plan", proposal);
		const output = res.content[0].text;
		assert.match(output, /D · 盘面解读[\s\S]*【已核验时间线】[\s\S]*无法解释此前转折/);
		assert.doesNotMatch(output, /已发布基线|技术指标|技术均线/);
		assert.equal(s.baseline, 0);
		const before = market.calls.length;
		const again = await s.execute(comparisonTool);
		assert.ok(output.includes(again.content[0].text));
		assert.equal(before, market.calls.length);
		assert.equal(s.events.filter(e => e.event === "market_read" && e.tool === comparisonTool).length, 1);
		assert.ok(s.events.some(e => e.event === "reply_profile" && e.mode === "movement" && e.horizon === "today"));
		const submitted = await s.execute("tunmeng_submit", { structured: { timeline: true, stance: "偏中性" } });
		assert.ok(!submitted.isError, submitted.content[0].text);
		const answer = s.turn.finish();
		assert.ok(!answer.partial);
		assert.match(answer.text, /^### 广合科技（A股）｜.*同步翻红[\s\S]*09:48[\s\S]*10:50[\s\S]*5\.45%[\s\S]*13:00:54/);
		assert.doesNotMatch(answer.text, /🟡|选错的代价|收盘快照|投资咨询参考|合理价值区间/);
		assert.doesNotMatch(answer.text, /WeStock/i);
		if (card) assert.match(answer.text, /已核实资料/);
		else {
			assert.doesNotMatch(answer.text, /已核实资料|三季报净利倍增|E\d\./);
			if (process.argv.includes("--preview")) console.log(answer.text);
		}
		assert.ok((await s.execute(comparisonTool)).isError);
	}
});

test("近期仅使用同日期的日线，休市不生成时间线，补修及冻结禁止补查", async t => {
	const market = frozenMarket();
	t.after(market.restore);
	const setup = async (question: string, p = proposal) => {
		const s = session({ text: question + " " + codes.join(" ") });
		const item = await s.execute("tunmeng_plan", p);
		return { s, output: item.content[0].text };
	};
	const { s, output } = await setup("最近为何跑输");
	assert.match(output, /单日涨跌幅绝对值最大.*同日 change_pct/);
	assert.ok(!market.calls.includes(comparisonTool));
	s.turn.beginRepair();
	assert.ok((await s.execute(comparisonTool)).isError);
	const frozen = await setup(text, { ...proposal, time: "frozen", date: day });
	assert.ok((await frozen.s.execute(comparisonTool)).isError);
	market.tables.trade_calendar = market.tables.trade_calendar.replace("是", "否");
	const closed = await setup(text);
	assert.match(closed.output, /当日休市/);
	assert.doesNotMatch(closed.output, /【已核验时间线】本次优先|首次分钟末翻红 \|/);
});

test("直查可手动调对照，混合问题自动比较且保留交易判断，未核定的基准不能越过查询范围", async t => {
	const market = frozenMarket();
	t.after(market.restore);
	const simple = session({ text: "查询 " + codes.join(" ") + " 报价" });
	const query = { ...proposal, kind: "direct", scenes: [] };
	const original = await simple.execute("tunmeng_plan", query);
	assert.doesNotMatch(original.content[0].text, /当日对照/);
	const comparison = await simple.execute(comparisonTool);
	assert.match(comparison.content[0].text, /首次分钟末翻红/);
	assert.equal((await simple.execute(comparisonTool)).content[0].text, comparison.content[0].text);
	assert.equal(market.calls.filter(c => c === comparisonTool).length, 1);
	const trade = session({ text: text + "，现在能买吗 " + codes.join(" ") });
	const decision = await trade.execute("tunmeng_plan", query);
	assert.match(decision.content[0].text, /A · 操盘速览[\s\S]*首次分钟末翻红/);
	assert.equal(trade.baseline, 1);
	const unknown = session({ text: text + stock });
	assert.ok((await unknown.execute("tunmeng_plan", { ...proposal, benchmarks: ["sh000001"] })).isError);
	const allowed = await unknown.execute("tunmeng_plan", proposal);
	assert.ok(!allowed.isError);
	assert.match(allowed.content[0].text, /D · 盘面解读/);
});

test("行业目录缺分时，可通过公司业务中的简称唯一搜索概念作为补充基准", async t => {
	const market = frozenMarket();
	t.after(market.restore);
	market.tables.profile = "| code | business |\n| --- | --- |\n| sz001389 | 公司从事印制电路板（PCBs）研发 |";
	market.tables.tunmeng_market_search = "| code | name | sectorCategory |\n| --- | --- | --- |\n| pt01850822 | 印制电路板 | 申万三级行业清单 |\n| pt02101284 | PCB概念 | 聚源产业概念清单 |";
	market.tables.tunmeng_market_search += "\n| sz001389 | 广合科技 |  |";
	const s = session({ text: text + stock });
	const result = await s.execute("tunmeng_plan", { ...proposal, benchmarks: ["pt01850822"] });
	assert.match(result.content[0].text, /补充核定的对照 pt02101284/);
	assert.match(result.content[0].text, /PCB概念同步翻红/);
	assert.match(result.content[0].text, /pt01850822 未取得当日有效分钟线/);
	assert.equal(market.calls.filter(c => c === comparisonTool).length, 1);
});
