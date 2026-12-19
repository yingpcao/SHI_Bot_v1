import assert from "node:assert/strict";
import test from "node:test";
import { fallbackFacts, indexedEvidence, renderVerified, verifyReply } from "../src/agent/structured-reply.ts";
import type { Plan } from "../src/agent/routes.ts";

const date = "2026-12-12";
const timing: Plan = { kind: "decision", time: "current", scenes: ["timing"], codes: ["sh600301"], benchmarks: ["usTEST"] };

test("走势解读区分同期对照、盘后消息和旧报价，拒绝解释时仍保留事实", () => {
	const plan: Plan = { kind: "direct", scenes: ["drawdown"], movement: "today", time: "current",
		codes: ["sh600301"], benchmarks: ["sh000300", "usTEST"] };
	const quotes = indexedEvidence({ tool: "tunmeng_market_quotes", codes: ["sh600301", "sh000300", "usTEST"],
		text: [
			"| code | time | change_percent | chg_5d |", "| --- | --- | --- | --- |",
			"| sh600301 | 20261211150000 | -2 | -4 |", "| sh000300 | 20261211150000 | -1 | -2 |",
			"| usTEST | 20261211150000 | -1 | -2 |", "| sh000300 | 20261210150000 | -1 | -2 |",
		].join("\n") }, "E1");
	const news = indexedEvidence({ tool: "tunmeng_news", codes: plan.codes,
		text: [
			"| time | title |", "| --- | --- |", "| 2026-12-11 09:00:00 | 盘前消息 |", "| 2026-12-11 18:01:00 | 盘后消息 |",
			"| 2026-12-11 | 时间不明 |", "| 2026-10-10 12:00 | 旧闻 |", "| 2026-12-10 19:00 | 昨晚消息 |",
			"| 2026-12-11 09:01 | 盘前消息 |", "| 2026-12-11 15:00 | 同一分钟 |",
		].join("\n") }, "E2");
	const history = indexedEvidence({ tool: "tunmeng_market_history", codes: plan.codes, view: "kline",
		text: "| date | change_pct |\n| --- | --- |\n| 2026-12-10 | 2 |\n| 2026-12-11 | -2 |" }, "E3");
	const rows = new Map([...quotes.rows, ...news.rows, ...history.rows].map(row => [row.id, row]));
	const own = { row: "E1.1", field: "change_percent" }, peer = { row: "E1.2", field: "change_percent" };
	const check = (evidence: typeof own[], asOf = "2026-12-11", context = plan) =>
		verifyReply({ facts: [own], analysis: [{ section: "关注条件", text: "可能受到共同因素影响。", evidence }] }, rows, context, asOf);
	for (const evidence of [[own], [own, { ...peer, row: "E1.3" }], [own, { ...peer, row: "E1.4" }],
		[own, peer, { row: "E2.2", field: "title" }], [own, { row: "E2.4", field: "title" }],
		[own, { row: "E2.7", field: "title" }], [own, peer, { ...peer, row: "E1.4" }],
		[own, { row: "E2.2", field: "title" }], [own, { row: "E2.3", field: "title" }], [{ row: "E2.1", field: "title" }]]) {
		const result = check(evidence);
		assert.equal(result.issues[0]?.code, "movement_basis");
		assert.equal(result.facts.length, 1);
		assert.equal(result.analysis.length, 0);
		assert.match(renderVerified(result, plan, true), /现有资料还不足以解释这次波动/);
	}
	assert.equal(check([own, peer], date).issues[0]?.code, "movement_basis");
	assert.equal(check([own, peer]).issues.length, 0);
	for (const row of ["E2.1", "E2.5", "E2.6"]) assert.equal(check([own, { row, field: "title" }]).issues.length, 0);
	const recent: Plan = { ...plan, movement: "recent" };
	const result = check([own, peer].map(ref => ({ ...ref, field: "chg_5d" })), date, recent);
	assert.equal(result.issues.length, 0);
	assert.match(renderVerified(result, recent, false), /可能的影响因素[\s\S]*近 5 日涨跌幅 -4%/);
	const closed = indexedEvidence({ tool: "tunmeng_events_risk", codes: [], view: "trade_calendar", market: "hs",
		text: "| date | isTrading |\n| --- | --- |\n| 2026-12-11 | 否 |" }, "E4");
	rows.set("E4.1", closed.rows[0]);
	assert.equal(check([own, peer]).issues[0]?.code, "movement_basis");
});

test("华锡有色 facts bind to a specific row, date, currency and field", () => {
	const source = indexedEvidence({
		codes: timing.codes.concat(timing.benchmarks ?? []),
		tool: "tunmeng_market_quotes",
		text: [
			"| code | name | time | price_currency | price | prev_close |",
			"| --- | --- | --- | --- | --- | --- |",
			"| sh600301 | 华锡有色 | 20261211150000 | CNY | 21.23 | 20 |",
			"| usTEST | 测试证券 | 20261211160000 | USD | 55.22 | 52 |",
		].join("\n"),
	}, "E1");
	assert.match(source.text, /\| E1\.1 \| sh600301/);
	const rows = new Map(source.rows.map(row => [row.id, row]));
	const own = { row: "E1.1", field: "price", code: "sh600301", date: "2026-12-11", currency: "CNY" };
	const output = verifyReply({
		facts: [own, { ...own, row: "E1.2" }, { ...own, field: "wrong" }, { ...own, date }, { ...own, currency: "USD" }],
		analysis: [
			{ section: "结论", text: "先等进一步证据。", evidence: [own] },
			{ section: "关注条件", text: "上涨概率为 80%。", evidence: [own] },
		],
		gaps: ["目前还需核对进一步的经营证据。"],
	}, rows, timing, date);
	assert.deepEqual(output.issues.map(issue => issue.code), [
		"scope_mismatch", "field_missing", "date_mismatch", "currency_mismatch", "text_unverified",
	]);
	const reply = renderVerified(output, timing, true);
	assert.match(reply, /华锡有色 sh600301 · 2026-12-11 15:00:00 · 报价快照 21\.23 元/);
	assert.match(output.facts[0].text, /华锡有色 sh600301 · 报价快照 21\.23 CNY（行情，2026-12-11 15:00:00）/);
	assert.match(reply, /下一|先等进一步证据/);
	assert.doesNotMatch(reply, /55\.22|80%|USD|E1\.1/);
});

test("Historical quotes reject nearby dates. Calendar rows and ETF fields preserve their own scope.", () => {
	const calendar = indexedEvidence({
		codes: [], tool: "tunmeng_events_risk", view: "trade_calendar", market: "us",
		text: "### US\n| date | isTrading |\n| --- | --- |\n| 2026-12-11 | 是 |\n| 2026-12-12 | 否 |",
	}, "E2");
	const fund = indexedEvidence({
		codes: ["sh510300"], tool: "tunmeng_etf", view: "nav",
		text: "| date | nav |\n| --- | --- |\n| 2026-12-11 | 4.25 |",
	}, "E3");
	const frames = new Map([...calendar.rows, ...fund.rows].map(row => [row.id, row]));
	const historical: Plan = { kind: "direct", time: "historical_quote", date, scenes: [], codes: ["sh510300"] };
	const references = [
		{ row: "E2.1", field: "isTrading" },
		{ row: "E2.2", field: "isTrading" },
		{ row: "E3.1", field: "nav" },
	];
	const selected = verifyReply({ facts: references }, frames, historical, date);
	assert.deepEqual(selected.issues.map(issue => issue.code), ["date_mismatch", "date_mismatch"]);
	assert.equal(selected.facts[0].text, "US · 是否开市 否（事件资料，2026-12-12）");
	const etf = verifyReply({ facts: [references[2]] }, frames, { ...historical, time: "current" }, date);
	assert.match(etf.facts[0].text, /sh510300 · 单位净值 4\.25/);
	assert.deepEqual(fallbackFacts(frames, historical, date), selected.facts);
});
