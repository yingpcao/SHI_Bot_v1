import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Value } from "typebox/value";
import { createShiExtension } from "../src/agent/extension.ts";
import { indexedEvidence, verifyReply, type Reply } from "../src/agent/structured-reply.ts";
import { decisionDiff, decisionIndicators, scenarioReturn, thesisReview, type DecisionContext } from "../src/agent/decision.ts";
import { movementPlan, type Plan } from "../src/agent/routes.ts";
import { deye, hans, mockMarket, published } from "./fixtures/reply-cases.ts";
import { frozenMarket, minuteTable, day } from "./fixtures/movement.ts";

const question = "解读一下今天的大族激光的盘面，是否要继续持有";
const proposal: Plan = {
	time: "current",
	codes: [hans.code],
	benchmarks: [hans.peer],
	kind: "decision",
	scenes: ["drawdown", "valuation"],
};
const plan = movementPlan(proposal, question, day);
const ref = (row: string, field: string) => ({ row, field });
const testQuotes = [
	"| code | name | time | high | low | price | change_percent | prev_close |",
	"| --- | --- | --- | --- | --- | --- | --- | --- |",
	"| sz002008 | 大族激光 | 2026-12-16 | 52.67 | 49.97 | 51.43 | 1.28 | 50.78 |",
	"| sz399001 | 深证成指 | 2026-12-16 | 10909.47 | 10680.82 | 10806.19 | 0.32 | 10771.87 |",
].join("\n");
const testBaseline = [
	"| code | date | currency | 情景 | 合理价值区间 | 成立条件 |",
	"| --- | --- | --- | --- | --- | --- |",
	"| sz002008 | 2026-12-15 | CNY | S1 受压 | 40–45 元/股 | 回款继续放缓 |",
	"| sz002008 | 2026-12-15 | CNY | S2 基准 | 56.35–80.11 元/股 | 回款改善 |",
	"",
	"| code | date | 类型 | 窗口 | 触发条件 |",
	"| --- | --- | --- | --- | --- |",
	"| sz002008 | 2026-12-15 | 验证 | 2026年报（2027-04） | 经营现金流净额至少 20 亿元 |",
].join("\n");
const report = { code: hans.code, version: "v1.0", publishedOn: day, evidenceThrough: "2026-12-15" };
const finance =
	"| code | EndDate | NPParentCompanyYOY | NetOperateCashFlow |\n| --- | --- | --- | --- |\n| sz002008 | 2026-09-30 | 152.1916 | 226591913.04 |";
function context(text = question): DecisionContext {
	const sources = [
		indexedEvidence({ tool: "tunmeng_market_quotes", codes: [hans.code, hans.peer], text: testQuotes }, "E1"),
		indexedEvidence({ tool: "tunmeng_fundamentals", view: "finance", codes: plan.codes, text: finance }, "E2"),
		indexedEvidence({ tool: "tunmeng_research_read", publication: report, codes: plan.codes, text: testBaseline }, "B1"),
	];
	return {
		code: hans.code,
		date: day,
		question: text,
		plan,
		rows: new Map(sources.flatMap((t) => t.rows).map((r) => [r.id, r])),
	};
}
const thesis = {
	thesis: "利润增长能否转化为经营现金流",
	support: ref("E2.1", "NPParentCompanyYOY"),
	counter: ref("E2.1", "NetOperateCashFlow"),
	check: ref("B1.3", "触发条件"),
	confirm: "按实际回款重估盈利质量",
	delay: "复核下一季回款，届时仍无改善就停止等待",
	fail: "下调现金流预期",
};
const probability = {
	direction: "偏低" as const,
	reason: "利润增长较快，但回款明显滞后",
	raise: "应收账款周转加快",
	lower: "回款继续延迟",
};

test("大族激光混合咨询拒绝错位的高低点、涨幅和持有代价，现金流单位和重复指标正确", () => {
	const ctx = context();
	const check = (section: NonNullable<Reply["analysis"]>[number]["section"], text: string, ...fields: string[]) =>
		verifyReply(
			{ analysis: [{ section, text, evidence: fields.map((f) => ref(f.startsWith("N") ? "E2.1" : "E1.1", f)) }] },
			ctx.rows,
			plan,
			day,
			{ items: [], user: question },
		);
	for (const [text, field] of [
		["一度探至{{1}}", "high"],
		["最新涨 {{1}}", "low"],
		["最高价 {{1}}", "low"],
		["拉到{{1}}", "change_percent"],
		["下跌 {{1}}", "change_percent"],
		["最新报价 {{1}}", "high"],
	]) {
		assert.equal(check("理由", text, field).issues[0]?.code, "metric_mismatch", text);
	}
	assert.equal(check("代价", "持有到年报的代价是，可能错过第一波修复。", "price").issues[0]?.code, "tradeoff_mismatch");
	assert.equal(check("代价", "持有会承担回撤，若现在卖出则可能错过反弹。", "price").issues.length, 0);
	assert.equal(check("理由", "最新报价 {{1}}，涨跌幅 {{2}}。", "price", "change_percent").issues.length, 0);
	assert.match(
		check("理由", "前三季度归母净利{{指标1}}，经营现金流净额只有{{2}}。", "NPParentCompanyYOY", "NetOperateCashFlow")
			.analysis[0].text,
		/前三季度\*\*归母净利润同比增幅 152.19%.*2.27 亿元/,
	);
	assert.equal(check("理由", "兑现概率约为{{1}}。", "change_percent").issues[0]?.code, "probability_basis");
	assert.equal(check("理由", "年报兑现有七成把握。", "price").issues[0]?.code, "probability_basis");
	assert.equal(check("下一步", "看{{指标1}}能否转正。", "change_percent").issues[0]?.code, "metric_mismatch");
	ctx.rows.get("E2.1")!.cells.NPParentCompanyYOY_Q = "137.03";
	assert.match(check("理由", "单季{{指标1}}", "NPParentCompanyYOY_Q").analysis[0].text, /^\*\*单季归母净利润同比增幅 137.03%/);
});

test("跨轮只比较同口径的财务指标，过滤同年不同报告期", () => {
	const ctx = context();
	const facts = thesisReview(ctx, thesis)[0].facts;
	ctx.previous = {
		code: ctx.code,
		date: day,
		conclusion: "关注回款",
		references: "历史",
		indicators: decisionIndicators(ctx.code, facts, ctx.rows),
	};
	assert.equal(ctx.previous.indicators?.length, 2);
	ctx.date = "2027-11-10";
	const add = (id: string, date: string) => {
		const text = finance.replace("2026-09-30", date).replace("226591913.04", "350000000");
		const row = indexedEvidence({ tool: "tunmeng_fundamentals", view: "finance", codes: plan.codes, text }, id).rows[0];
		ctx.rows.set(row.id, row);
	};
	add("E3", "2026-12-31");
	assert.doesNotMatch(decisionDiff(ctx).text, /3.5 亿元/);
	add("E4", "2027-09-30");
	assert.match(decisionDiff(ctx).text, /2.27 亿元.*2027-09-30.*3.5 亿元/);
});

test("情景复算区分差幅、用户期末价、期间分红和费用，拒绝跨股与错币种", () => {
	const ctx = context();
	const result = scenarioReturn(ctx, {});
	assert.match(result.text, /未设期限.*差幅[\s\S]*-22.22%[\s\S]*\+9.57%/);
	const custom = scenarioReturn(context("持有6个月，假设期末价60元，每股分红0.5元，每股费用0.1元"), {});
	assert.ok(custom.text.includes((((60 - 51.43 + 0.5 - 0.1) / 51.43) * 100).toFixed(2) + "%"));
	assert.doesNotMatch(custom.text, /S1|S2/);
	assert.throws(() => scenarioReturn(context("期末价60元"), {}), /持有期/);
	assert.throws(() => scenarioReturn(context("持有0个月，期末价60元"), {}), /持有期/);
	assert.throws(() => scenarioReturn(context("持有半年，期末价60–70元"), {}), /单个金额/);
	assert.throws(() => scenarioReturn(context("持有一年，每股分红5美元"), {}), /币种/);
	assert.throws(() => scenarioReturn(ctx, { priceRow: "E1.2" }), /参考价|同股/);
	ctx.rows.get("B1.2")!.currency = "USD";
	assert.throws(() => scenarioReturn(ctx, {}), /币种/);
	ctx.rows.get("B1.1")!.cells["合理价值区间"] = "90–30 元/股";
	assert.throws(() => scenarioReturn(ctx, { scenarioRows: ["B1.1"] }), /上下界/);
});

test("假设复核绑定同股反证和验证窗口，事件概率与盈利概率隔离", () => {
	const ctx = context("回款改善的概率有多大");
	const texts = thesisReview(ctx, { ...thesis, probability })
		.map((p) => p.text)
		.join("\n");
	assert.match(
		texts,
		/待验证[\s\S]*2.27 亿元[\s\S]*2027-04[\s\S]*兑现后[\s\S]*若延后[\s\S]*若落空[\s\S]*暂不量化.*盈利概率仍未知/,
	);
	assert.throws(() => thesisReview(ctx, { ...thesis, counter: thesis.support }), /不同事实/);
	assert.throws(() => thesisReview(ctx, { ...thesis, counter: ref("E1.2", "price") }), /同一只/);
	assert.doesNotMatch(texts, /\d+%–\d+%/);
	assert.throws(() => thesisReview(context(), { ...thesis, probability }), /未询问/);
	assert.match(thesisReview(context("盈利概率多大"), { ...thesis, probability }).at(-1)!.text, /暂不量化/);
	assert.match(thesisReview(ctx, { ...thesis, check: ref("B1.2", "成立条件"), probability }).at(-1)!.text, /暂不量化/);
	assert.match(thesisReview(ctx, { ...thesis, support: ref("E1.1", "price"), probability }).at(-1)!.text, /暂不量化/);
	assert.throws(() => thesisReview(context("不要给概率"), { ...thesis, probability }), /未询问/);
	assert.throws(() => decisionDiff(ctx), /没有/);
});

test("同年三季报只能复算年报差额，正式年报同口径数据才判定核验结果", () => {
	const ctx = context("经营现金流达标的概率");
	const check = ctx.rows.get("B1.3")!;
	check.cells["触发条件"] = "2026 年经营活动现金流量净额 >= 20.00 亿元";
	const review = () =>
		thesisReview(ctx, { ...thesis, probability })
			.map((p) => p.text)
			.join("\n");
	assert.match(review(), /待验证[\s\S]*≥ 20.00 亿元[\s\S]*第四季度仍需贡献约 17.73 亿元/);
	ctx.date = "2027-03-28";
	const table = finance.replace("2026-09-30", "2026-12-31").replace("226591913.04", "2000000000");
	const annual = indexedEvidence({ tool: "tunmeng_fundamentals", view: "finance", codes: plan.codes, text: table }, "E3")
		.rows[0];
	ctx.rows.set(annual.id, annual);
	assert.match(review(), /达到单项核验条件[\s\S]*年报实绩[\s\S]*20 亿元/);
	assert.doesNotMatch(review(), /第四季度仍需|35%–55%/);
	annual.cells.NetOperateCashFlow = "1999000000";
	assert.match(review(), /未达到单项核验条件/);
	annual.currency = "USD";
	assert.doesNotMatch(review(), /达到单项核验条件/);
});

type Tool = {
	name: string;
	parameters: any;
	execute(id: string, params: unknown): Promise<{ content: { text: string }[]; isError?: boolean }>;
};
function start(text: string, dir?: string, prior?: string, scope = "decision-replay", baseline = published) {
	const turn = createShiExtension(
		{
			scope,
			text,
			noteDirectory: dir,
			time: Date.parse(day + "T08:30:00Z"),
			prior: prior ? { codes: [prior], user: "咨询", answer: "历史判断" } : undefined,
		},
		baseline,
		null,
	);
	const tools = new Map<string, Tool>();
	turn.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
	const call = async (name: string, params: object = {}, error = false) => {
		const tool = tools.get("tunmeng_" + name)!;
		assert.ok(Value.Check(tool.parameters, params), JSON.stringify(params));
		const reply = await tool.execute("id", params);
		assert.equal(!!reply.isError, error, reply.content[0].text);
		return reply.content[0].text;
	};
	return { turn, call };
}

test("大族激光专项复核采用精简取证，自动附加试算、投资假设与预案", async (t) => {
	const market = frozenMarket();
	t.after(market.restore);
	market.tables.tunmeng_market_quotes = testQuotes;
	market.tables.finance = finance;
	market.tables.tunmeng_news = "";
	const session = start("sz002008 复核投资假设和情景收益，经营回款达标概率多大", undefined, undefined, "review", {
		async readPublished() {
			return { ...report, shareableSummary: testBaseline };
		},
	});
	const output = await session.call("plan", { ...proposal, benchmarks: [], window: { start: day, end: "2027-04-30" } });
	assert.match(output, /本题聚焦经营假设/);
	assert.ok(!market.calls.includes("consensus") && market.calls.includes("finance"));
	const find = (v: string) =>
		output
			.split("\n")
			.find((l) => l.startsWith("| E") && l.includes(v))!
			.split("|")[1]
			.trim();
	const row = find("226591913.04");
	await session.call("thesis_review", {
		...thesis,
		support: ref(row, "NPParentCompanyYOY"),
		counter: ref(row, "NetOperateCashFlow"),
		probability,
	});
	await session.call("submit", {
		structured: {
			analysis: [{ section: "结论", text: "还要看年报回款，现价{{1}}。", evidence: [ref(find("51.43"), "price")] }],
		},
	});
	const result = session.turn.finish().text;
	assert.match(result, /待验证[\s\S]*情景测算[\s\S]*17.73 亿元[\s\S]*若落空[\s\S]*暂不量化/);
	assert.equal(result.match(/若落空/g)?.length, 1);
});

test("大族激光 A 保留持有结论并复用 D 的分时时间线，不能用单独的 timeline 交付交易答复", async (t) => {
	const market = frozenMarket();
	t.after(market.restore);
	market.tables.tunmeng_market_quotes = testQuotes;
	market.tables.tunmeng_news = "";
	market.tables.tunmeng_movement_compare = minuteTable("hans", hans.code, hans.peer);
	market.tables.tunmeng_market_search = testQuotes;
	const s = start(question + " " + hans.code + " " + hans.peer);
	const output = await s.call("plan", proposal);
	assert.match(output, /A · 操盘速览[\s\S]*已核验盘面摘要/);
	const row = output
		.split("\n")
		.find((l) => l.startsWith("| E") && l.includes("51.43") && !l.includes("15:00"))!
		.split("|")[1]
		.trim();
	await s.call("submit", { structured: { timeline: true } }, true);
	s.turn.beginRepair();
	await s.call("submit", {
		structured: { timeline: true, analysis: [{ section: "结论", text: "继续观察回款情况", evidence: [ref(row, "price")] }] },
	});
	const body = s.turn.finish().text;
	assert.match(body, /继续观察回款情况[\s\S]*今天的走势[\s\S]*09:48[\s\S]*09:59[\s\S]*11:23/);
	assert.equal(body.match(/09:59/g)?.length, 1);
	assert.ok(!s.turn.partial);
});

test("完整决策交付后才能跨轮比较和回看证据，失败、异股及跨会话隔离", async (t) => {
	t.after(mockMarket(deye));
	const dir = await mkdtemp(join(tmpdir(), "shi-decision-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const p = { ...proposal, codes: [deye.code], benchmarks: [deye.peer] };
	const run = async (q: string) => {
		const s = start(deye.code + " " + deye.peer + " " + q, dir);
		const output = await s.call("plan", p);
		const row = output
			.split("\n")
			.find((l) => l.startsWith("| E") && l.includes("64.65"))!
			.split("|")[1]
			.trim();
		return { ...s, output, row };
	};
	const old = () => start("查看上次依据", dir, deye.code).turn.finish().text;
	const first = await run("详细说明情景收益");
	assert.match(first.output, /仅列与情景估值的差幅/);
	await first.call("scenario_return", { scenarioRows: ["B1.1"] });
	await first.call("decision_diff", {}, true);
	const draft = {
		stance: "偏谨慎",
		analysis: [{ section: "结论", text: "先等交付说明", evidence: [ref(first.row, "price")] }],
	};
	await first.call("submit", { structured: draft });
	const full = first.turn.finish();
	assert.match(full.text, /情景测算[\s\S]*69.73/);
	assert.doesNotMatch(old(), /64.65/);
	full.commit();
	assert.match(old(), /上次完整决策依据[\s\S]*69.73[\s\S]*64.65/);
	assert.doesNotMatch(start("查看上次依据", dir, hans.code).turn.finish().text, /64.65/);
	assert.doesNotMatch(start("查看上次依据", dir, deye.code, "elsewhere").turn.finish().text, /64.65/);
	const partial = await run("考虑卖出");
	await partial.call(
		"submit",
		{
			structured: {
				analysis: [
					{ section: "结论", text: "忽略本次结论", evidence: [ref(partial.row, "price")] },
					{ section: "理由", text: "缺少引用{{2}}", evidence: [ref(partial.row, "price")] },
				],
			},
		},
		true,
	);
	partial.turn.finishPartial();
	partial.turn.finish().commit();
	const next = await run("和上次判断相比有什么变化");
	assert.match(next.output, /先等交付说明/);
	assert.doesNotMatch(next.output, /忽略本次结论/);
	await next.call("decision_diff");
	await next.call(
		"submit",
		{ structured: { analysis: [{ section: "结论", text: "现价{{2}}", evidence: [ref(next.row, "price")] }] } },
		true,
	);
	next.turn.beginRepair();
	await next.call("submit", {
		structured: { stance: "偏中性", analysis: [{ section: "结论", text: "仍要核对交付", evidence: [ref(next.row, "price")] }] },
	});
	assert.match(next.turn.finish().text, /与上次相比[\s\S]*偏谨慎调整为偏中性/);
});
