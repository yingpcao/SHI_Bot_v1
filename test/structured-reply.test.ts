import assert from "node:assert/strict";
import test from "node:test";
import { fallbackFacts, indexedEvidence, renderVerified, verifyReply } from "../src/agent/structured-reply.ts";
import type { Plan } from "../src/agent/routes.ts";

const date = "2026-12-12";
const timing: Plan = { kind: "decision", time: "current", scenes: ["timing"], codes: ["sh600301"], benchmarks: ["usTEST"] };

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
	assert.match(reply, /华锡有色 sh600301 · 报价快照 21\.23 CNY（行情，2026-12-11 15:00:00）/);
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
