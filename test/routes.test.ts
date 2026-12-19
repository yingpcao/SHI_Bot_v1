import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { Value } from "typebox/value";
import { planCalls, normalizePlan, planSchema, sectorCalls, SCENARIOS } from "../src/agent/routes.ts";
import { WESTOCK_TOOLS } from "../src/agent/market/tools.ts";
import { createMarketReader } from "../src/agent/market/reader.ts";
import { deliver } from "../src/agent/delivery.ts";
import { CFG } from "../src/core/config.ts";

test("走势对照分开查询个股与指数，指定区间同时约束日线和交易日历", () => {
	const today = "2026-12-15";
	const calls = planCalls({
		kind: "direct", codes: ["sh600301"], benchmarks: ["sh000300", "sw1_pt01801080"], time: "current",
		scenes: ["drawdown"], movement: "recent", window: { start: "2026-11-15" },
	}, today);
	for (const { tool, params } of calls) {
		const schema = WESTOCK_TOOLS.find(item => item.name === tool)!.parameters;
		assert.ok(Value.Check(schema, params), JSON.stringify(params));
		if (tool === "tunmeng_market_history" || params.view === "trade_calendar") {
			assert.equal(params.start, "2026-11-15");
			assert.equal(params.end, today);
		}
	}
	const history = calls.filter(call => call.tool === "tunmeng_market_history");
	assert.deepEqual(history.map(call => call.params.codes), [["sh600301"], ["sh000300"], ["sw1_pt01801080"]]);
	const recent = planCalls({ kind: "direct", codes: ["sh600301"], time: "current", movement: "recent",
		scenes: ["drawdown"], benchmarks: ["sh000300"] }, today);
	assert.deepEqual(recent.filter(call => call.tool === "tunmeng_market_history").map(call => call.params.codes),
		[["sh600301"], ["sh000300"]]);
});

test("all six investment routes use registered schemas, batch peers, and respect market limits", () => {
	const schemas = new Map(WESTOCK_TOOLS.map(tool => [tool.name, tool.parameters] as const));
	assert.deepEqual([...schemas.keys()], [
		"tunmeng_market", "tunmeng_market_quotes", "tunmeng_market_history", "tunmeng_market_search",
		"tunmeng_macro", "tunmeng_news", "tunmeng_etf", "tunmeng_fundamentals",
		"tunmeng_expectations", "tunmeng_capital", "tunmeng_events_risk", "tunmeng_sector_chain",
	]);
	const day = "2026-12-11";
	const plan = normalizePlan({
		kind: "decision", scenes: [...SCENARIOS], codes: ["sh600519", "sh600036", "hk00700", "usAAPL"],
		benchmarks: ["sh000300", "hkHSI", "us.IXIC"], time: "current", window: { start: "2026-12-12" },
	}, day);
	assert.ok(Value.Check(planSchema, plan));
	const calls = [...planCalls(plan, day), ...sectorCalls(plan, ["sw1_pt01801080"])];
	for (const call of calls) {
		assert.ok(Value.Check(schemas.get(call.tool)!, call.params), JSON.stringify(call));
	}
	assert.ok(calls.some(call => call.tool === "tunmeng_market_history" && call.params.view === "kline" &&
		JSON.stringify(call.params.codes) === JSON.stringify(["sh600519", "sh600036", "sh000300"])));
	assert.deepEqual(calls.filter(call => call.params.view === "trade_calendar").map(call => call.params.market), ["hs", "hk", "us"]);
	assert.ok(calls.some(call => call.tool === "tunmeng_capital" && call.params.view === "short"));
	assert.ok(calls.some(call => call.params.view === "finance" && call.params.statement === "cashflow"));
	assert.ok(calls.some(call => call.params.view === "dividend" && call.params.include_pending === true));
	assert.ok(calls.some(call => call.tool === "tunmeng_sector_chain" && call.params.view === "forecast"));
	for (const call of calls.filter(call => call.params.view === "risk")) {
		assert.ok((call.params.codes as string[]).length <= 4);
		assert.ok((call.params.codes as string[]).every(code => code.startsWith("sh")));
	}
	assert.deepEqual(planCalls({ ...plan, time: "frozen", date: "2026-12-01" }, day), []);
	const quotes = planCalls({ ...plan, time: "historical_quote", date: "2026-12-01" }, day);
	assert.ok(quotes.every(call => call.params.date === "2026-12-01" && ["tunmeng_market_quotes", "tunmeng_events_risk"].includes(call.tool)));
});

test("decisions validate template, subjective probability, calculations, and unsupported price levels", () => {
	const answer = "🟡 结论\n在等什么\n{{概率}}\n现价与剧本\n{{计算1}}\n下一步";
	const evidence = [{ tool: "tunmeng_market_quotes", text: "测试支持条目。测试风险条目。" }];
	const base = {
		decision: true, deep: false, hindsight: false, evidence, basis: "",
		calculations: [{ equation: "(22-20)/20", value: "10%" }],
	};
	const output = deliver({
		answer, probabilities: [{ kind: "事件发生", object: "假设兑现", horizon: "下一报告期", lower: 40, upper: 50, support: "测试支持条目", counter: "测试风险条目" }],
	}, base);
	assert.match(output, /未经统计校准/);
	assert.match(output, /40%–50%/);
	assert.match(output, /不构成收益承诺/);
	assert.match(output, /\(22-20\)\/20 ≈ 10%/);
	assert.throws(() => deliver({ answer: answer + "\n支撑位 20 元" }, base), /连续行情/);
	assert.throws(() => deliver({ answer: answer + "\n概率 50%" }, base), /probabilities/);
	assert.throws(() => deliver({ answer: answer + "\n(22-20)/20=10%" }, base), /复算/);
	assert.throws(() => deliver({ answer: answer + "\n参考价 23 元" }, base), /数值未核验/);
	assert.match(deliver({ answer: answer + "\n参考价 23 元" }, { ...base, basis: "参考价 23 元" }), /23 元/);
});

test("WeStock batch technical readings retain both symbols and empty consensus is a gap", async () => {
	const temp = await mkdtemp(join(tmpdir(), "shi-westock-"));
	const previous = { executable: CFG.westock, options: process.env.NODE_OPTIONS };
	try {
		const table = (head: string[], rows: (string | number)[][]) =>
			[head, head.map(() => "---"), ...rows].map(row => "| " + row.join(" | ") + " |").join("\n");
		const indicators = ["MA_5", "MA_10", "MA_20", "MA_60", "DIF", "DEA", "MACD", "RSI_6", "BOLL_UPPER", "BOLL_MID", "BOLL_LOWER"];
		const end = "2024-12-31";
		const codes = ["sh601398", "sh000001"];
		const technical = table(["date", "closePrice", ...indicators, "symbol"], codes.flatMap((code, index) =>
			Array.from({ length: 60 }, (_, offset) => [
				new Date(Date.parse(end) - offset * 86_400_000).toISOString().slice(0, 10),
				index === 0 ? 6 : 3300, ...indicators.map(() => "1234.5678"), code,
			])));
		const empty = table(["key", "value"], [["code", "hk01398"]]);
		const consensus = "#### hk00700\n\n" + table(["period", "epsForecast"], [["2025Q4", 7.64]]);
		const outputs = {
			"technical:sh601398,sh000001": technical,
			"consensus:hk01398": empty,
			"consensus:hk00700,hk01398": consensus + "\n\n" + empty,
		};
		const preload = join(temp, "westock.mjs");
		await writeFile(preload, `import { basename } from "node:path";
const outputs = ${JSON.stringify(outputs)};
const key = basename(process.argv[1]) + ":" + process.argv[2];
if (!(key in outputs)) process.exit(1);
console.log(outputs[key]);
process.exit(0);
`);
		CFG.westock = { executable: process.execPath };
		process.env.NODE_OPTIONS = "--import=" + pathToFileURL(preload).href;

		const market = createMarketReader(() => undefined);
		const call = { tool: "tunmeng_market_history" as const, params: { codes, view: "technical", period: "day", limit: 60, end } };
		const excerpt = await market.batch([call]);
		assert.match(excerpt, /\| sh601398 \| 2024-12-31 \| 6 \|/);
		assert.match(excerpt, /\| sh000001 \| 2024-12-31 \| 3300 \|/);
		assert.ok(market.evidence[0].usable);
		assert.doesNotMatch(market.evidence[0].text, /无可核验的技术指标/);
		assert.match(market.evidence[0].text, /sh000001｜实际样本/);

		const missing = await market.read("tunmeng_expectations", { view: "consensus", codes: ["hk01398"] });
		assert.equal(missing.details?.readIssue?.code, "READ_EMPTY");
		assert.equal(missing.details?.readIssue?.nextAction, "keep_gap");
		assert.equal(market.evidence[1].usable, false);

		const mixed = await market.read("tunmeng_expectations", { view: "consensus", codes: ["hk00700", "hk01398"] });
		const mixedText = mixed.content.find(block => block.type === "text")?.text ?? "";
		assert.match(mixedText, /未返回 hk01398 的一致预期明细/);
		assert.match(mixedText, /\| 2025Q4 \| 7\.64 \|/);
		assert.ok(market.evidence[2].usable);
	} finally {
		CFG.westock = previous.executable;
		if (previous.options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous.options;
		await rm(temp, { recursive: true, force: true });
	}
});
