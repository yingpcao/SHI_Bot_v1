import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalBaselineReader } from "../src/agent/baseline.ts";
import { createShiExtension } from "../src/agent/extension.ts";
import { loadReplyTemplates } from "../src/agent/reply/templates.ts";
import { indexedEvidence, renderVerified, verifyReply } from "../src/agent/structured-reply.ts";
import type { Plan } from "../src/agent/routes.ts";
import { CFG } from "../src/core/config.ts";

const day = "2026-12-15";
const doc = (overrides: Record<string, unknown> = {}) => ({
	code: "002881.SZ", name: "美格智能", date: day, asOf: day + " 10:12 北京时间",
	version: "v2.0", currency: "CNY", type: "高成长型（主）/ 周期型（次）", thesis: "现价高于基准增长上沿，落入高增长区间下沿。",
	scenarios: [
		{ id: "BASE", name: "存量基本面基准", range: "9.84-12.58 元/股", conditions: "停止新增扩张，按名义通胀平缓增长。" },
		{ id: "S2", name: "基准增长", range: "19.56-27.56 元/股", conditions: "海外稳健放量，毛利率守住 17.5%–18.0%。" },
	],
	checks: [{ id: "C1_GM_27Q1_DOWN", kind: "预警", window: "2027Q1季报（2027-04）", condition: "2027Q1 综合毛利率跌破 16.0%" }],
	gaps: ["跨期持续条件需按季报人工复核。"], imported: day, ...overrides,
});
const fileName = (date: string) => `VALUATION_BASELINE-美格智能-002881.SZ-${date}.json`;

function turnTools(turn: ReturnType<typeof createShiExtension>) {
	type ToolDef = { name: string; execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: { text: string }[]; isError?: boolean }> };
	const tools = new Map<string, ToolDef>();
	turn.factory({ registerTool: (definition: ToolDef) => tools.set(definition.name, definition) } as never);
	return tools;
}

async function fixture(files: { name: string; body: unknown }[]) {
	const directory = await mkdtemp(join(tmpdir(), "shi-baseline-"));
	const stock = join(directory, "002881.SZ");
	await mkdir(stock);
	for (const file of files) await writeFile(join(stock, file.name), typeof file.body === "string" ? file.body : JSON.stringify(file.body));
	return directory;
}

test("本地基线按文件名日期择新，主体与发布门禁逐项核验", async () => {
	const directory = await fixture([
		{ name: fileName("2026-12-02"), body: doc({ date: "2026-12-02", asOf: "2026-12-02 15:00 北京时间", version: "v1.0", imported: "2026-12-02" }) },
		{ name: fileName(day), body: doc() },
		{ name: fileName("2026-12-20"), body: doc({ date: "2026-12-20", asOf: "2026-12-20 10:00 北京时间", imported: "2026-12-20" }) },
	]);
	try {
		const reader = createLocalBaselineReader(directory);
		const current = await reader.readPublished("sz002881", day);
		assert.ok(current);
		assert.equal(current.version, "v2.0");
		assert.equal(current.publishedOn, day);
		assert.equal(current.evidenceThrough, day);
		assert.equal((await reader.readPublished("002881.SZ", day))?.version, "v2.0");
		assert.equal((await reader.readPublished("sz002881", "2026-12-10"))?.version, "v1.0");
		assert.equal(await reader.readPublished("sz002881", "2026-12-01"), undefined);
		assert.equal(await reader.readPublished("hk00700", day), undefined);
		assert.equal(await reader.readPublished("sz002881", "not-a-date"), undefined);
		assert.equal(await createLocalBaselineReader(join(directory, "absent")).readPublished("sz002881", day), undefined);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("主体、时间或内容不一致的档案按基线缺口处理", async () => {
	const cases = [
		doc({ code: "300638.SZ" }),
		doc({ date: "2026-12-14" }),
		doc({ asOf: "2026-12-16 10:00 北京时间" }),
		doc({ imported: "2026-12-14" }),
		doc({ imported: "2026-12-16" }),
		doc({ version: " " }),
		doc({ gaps: [null] }),
		doc({ gaps: [{ quote: "缺少缺口名称" }] }),
		doc({ gaps: [{ item: " " }] }),
		doc({ gaps: [{ item: "待复核", quote: {} }] }),
		doc({ scenarios: [] }),
		doc({ scenarios: [{ id: "S2", name: "基准增长", range: "面议", conditions: "" }] }),
		doc({ checks: [{ id: "C1" }] }),
		"{ broken json",
	];
	for (const body of cases) {
		const directory = await fixture([{ name: fileName(day), body }]);
		try {
			assert.equal(await createLocalBaselineReader(directory).readPublished("sz002881", day), undefined, JSON.stringify(body).slice(0, 80));
		} finally { await rm(directory, { recursive: true, force: true }); }
	}
});

test("对象和文本缺口可并存，择新时跳过发布日期倒置的档案，摘要只保留缺口名称", async () => {
	const earlier = "2026-12-10";
	const directory = await fixture([
		{ name: fileName(earlier), body: doc({
			date: earlier, asOf: earlier, imported: "2026-12-12",
			gaps: ["待披露季报", { item: "分部盈利明细", quote: "内部原文摘录" }],
			documents: { report: { text: "报告全文" } },
		}) },
		{ name: fileName(day), body: doc({ imported: earlier }) },
	]);
	try {
		const reader = createLocalBaselineReader(directory);
		assert.equal(await reader.readPublished("sz002881", "2026-12-11"), undefined);
		const report = await reader.readPublished("sz002881", day);
		assert.equal(report?.evidenceThrough, earlier);
		assert.match(report.shareableSummary, /基线缺口：待披露季报\n基线缺口：分部盈利明细/);
		assert.doesNotMatch(report.shareableSummary, /内部原文摘录|报告全文|object Object/);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("基线摘要渲染为可引用证据行，跨股与未来日期被拒绝", async () => {
	const directory = await fixture([{ name: fileName(day), body: doc() }]);
	try {
		const baseline = await createLocalBaselineReader(directory).readPublished("sz002881", day);
		assert.ok(baseline);
		assert.ok(baseline.shareableSummary.length <= 5800);
		const indexed = indexedEvidence({ tool: "tunmeng_research_read", codes: ["sz002881"], text: baseline.shareableSummary }, "B1");
		assert.match(indexed.text, /\| B1\.1 \| sz002881/);
		const rows = new Map(indexed.rows.map(row => [row.id, row]));
		const plan: Plan = { kind: "decision", time: "current", scenes: ["valuation"], codes: ["sz002881"] };
		const reference = { row: "B1.2", field: "合理价值区间" };
		const verified = verifyReply({
			facts: [reference, { row: "B1.3", field: "触发条件" }],
			analysis: [{ section: "关注条件", text: "毛利率防线跌破时估值锚下移。", evidence: [{ row: "B1.3", field: "触发条件" }] }],
		}, rows, plan, day);
		assert.deepEqual(verified.issues, []);
		assert.match(verified.facts[0].text, /sz002881 · S2 基准增长 · 合理价值区间 19\.56-27\.56 元\/股/);
		assert.match(verified.facts[1].text, /预警 · 2027Q1季报（2027-04） · 触发条件 2027Q1 综合毛利率跌破 16\.0%/);
		const reply = renderVerified(verified, plan, false);
		assert.match(reply, /基准增长/);
		assert.doesNotMatch(reply, /已发布内部基线|已核实资料|WeStock/i);
		const cross = verifyReply({ facts: [reference] }, rows, { ...plan, codes: ["hk00700"] }, day);
		assert.deepEqual(cross.issues.map(issue => issue.code), ["scope_mismatch", "empty_reply"]);
		const future = verifyReply({ facts: [{ ...reference, date: "2026-12-16" }] }, rows, plan, day);
		assert.deepEqual(future.issues.map(issue => issue.code), ["date_mismatch", "empty_reply"]);
		const historical = verifyReply({ facts: [reference] }, rows, { ...plan, time: "historical_quote", date: day }, day);
		assert.deepEqual(historical.issues.map(issue => issue.code), ["date_mismatch", "empty_reply"]);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("超长档案压缩后仍在摘要预算内且核验项完整", async () => {
	const long = "海外需求与毛利率假设。".repeat(20);
	const directory = await fixture([{ name: fileName(day), body: doc({
		thesis: long.repeat(3),
		scenarios: Array.from({ length: 12 }, (_, i) => ({ id: "S" + i, name: "情景" + i, range: "1.00-2.00 元/股", conditions: long.repeat(2) })),
		checks: Array.from({ length: 12 }, (_, i) => ({ id: "C" + i, kind: "预警", window: "2027Q1季报", condition: long })),
	}) }]);
	try {
		const baseline = await createLocalBaselineReader(directory).readPublished("sz002881", day);
		assert.ok(baseline);
		assert.ok(baseline.shareableSummary.length <= 5800, String(baseline.shareableSummary.length));
		for (let i = 0; i < 12; i++) assert.ok(baseline.shareableSummary.includes("| C" + i + " |"));
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("基线与行情分组后，判断所引的两条依据仍与正文编号对应", async () => {
	const directory = await fixture([{ name: fileName(day), body: doc({ imported: "2026-12-16" }) }]);
	try {
		const next = "2026-12-16";
		const report = await createLocalBaselineReader(directory).readPublished("sz002881", next);
		assert.ok(report);
		const { shareableSummary, ...publication } = report;
		const codes = ["sz002881"];
		const baseline = indexedEvidence({ tool: "tunmeng_research_read", codes, text: shareableSummary, publication }, "B1");
		const quote = indexedEvidence({ tool: "tunmeng_market_quotes", codes, text:
			"| code | date | currency | price |\n| --- | --- | --- | --- |\n| sz002881 | 2026-12-16 | CNY | 23.00 |" }, "E1");
		const rows = new Map([...baseline.rows, ...quote.rows].map(row => [row.id, row]));
		const plan: Plan = { kind: "decision", time: "current", scenes: ["valuation"], codes };
		const evidence = [{ row: "E1.1", field: "price" }, { row: "B1.2", field: "合理价值区间" }];
		const verified = verifyReply({ facts: evidence, analysis: [
			{ section: "结论", text: "报价落在基准增长情景区间内。", evidence },
		] }, rows, plan, next);
		assert.deepEqual(verified.issues, []);
		const reply = renderVerified(verified, plan, false, { profile: {
			mode: "deep", ...loadReplyTemplates().profiles.deep, evidenceDisplay: "full",
		} });
		assert.match(reply, /依据 2、1/);
		assert.match(reply, /已发布内部基线[\s\S]*发布于 2026-12-16 · 证据截至 2026-12-15\n1\. .*S2 基准增长/);
		assert.match(reply, /已核实资料\*\*\n2\. .*报价快照 23\.00 CNY/);
		assert.doesNotMatch(reply, /WeStock/i);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("直查、指定日行情和冻结判断均不读取估值报告", async () => {
	const previous = CFG.westock;
	CFG.westock = { executable: "shi-nonexistent-westock" };
	let reads = 0;
	try {
		for (const plan of [
			{ kind: "direct", scenes: [], time: "current" },
			{ kind: "decision", scenes: ["valuation"], time: "historical_quote", date: day },
			{ kind: "decision", scenes: ["valuation"], time: "frozen", date: day },
		]) {
			const turn = createShiExtension({ scope: "test-skip-baseline", text: "sz002881", time: Date.parse(day) },
				{ async readPublished() { reads++; return undefined; } }, null);
			const result = await turnTools(turn).get("tunmeng_plan")!.execute("plan", { ...plan, codes: ["sz002881"] });
			assert.ok(!result.isError, result.content[0].text);
			assert.doesNotMatch(result.content[0].text, /已发布基线/);
		}
		assert.equal(reads, 0);
	} finally { CFG.westock = previous; }
});

test("今日和近期走势按各自时段取行情和日历，不默认走估值或操作建议", async () => {
	const previous = CFG.westock;
	CFG.westock = { executable: "shi-nonexistent-westock" };
	let reads = 0;
	try {
		for (const topic of ["drawdown", "recent"] as const) {
			const turn = createShiExtension({
				scope: "test-moves", text: "sz002881 sh000300", time: Date.parse(day),
				intake: { topic, subject: "sz002881" },
			}, { async readPublished() { reads++; return undefined; } }, null);
			const result = await turnTools(turn).get("tunmeng_plan")!.execute("plan", {
				kind: topic === "recent" ? "decision" : "direct", scenes: ["valuation"], codes: ["sz002881"],
				benchmarks: ["sh000300"], time: "current",
			});
			const text = result.content[0].text;
			assert.ok(!result.isError, text);
			assert.match(text, /tunmeng_market_quotes.*sz002881.*sh000300/);
			assert.match(text, /trade_calendar/);
			assert.match(text, /notice_list/);
			assert.match(text, /tunmeng_news/);
			assert.ok(text.includes('"limit":' + (topic === "recent" ? 6 : 2) + ',"end":"' + day + '"'));
			assert.doesNotMatch(text, /已发布基线|tunmeng_fundamentals|tunmeng_expectations|technical/);
		}
		assert.equal(reads, 0);
		const followUp = createShiExtension({
			scope: "test-moves", text: "sz002881 跌了还能买吗", time: Date.parse(day),
			intake: { topic: "drawdown", subject: "sz002881", question: "跌了还能买吗" },
		}, { async readPublished() { reads++; return undefined; } }, null);
		const result = await turnTools(followUp).get("tunmeng_plan")!.execute("plan", {
			kind: "decision", scenes: ["timing"], codes: ["sz002881"], time: "current",
		});
		assert.match(result.content[0].text, /technical/);
		assert.match(result.content[0].text, /notice_list/);
		assert.equal(reads, 1);
	} finally { CFG.westock = previous; }
});

test("补仓卡片同时核对下跌原因与价值，明确只查报价时保留直查", async () => {
	const previous = CFG.westock;
	CFG.westock = { executable: "shi-nonexistent-westock" };
	let reads = 0;
	try {
		for (const question of [undefined, "想摊低成本", "只查报价"]) {
			const turn = createShiExtension({
				scope: "test-add-card", text: "sz002881", time: Date.parse(day),
				intake: { topic: "add", subject: "sz002881", question },
			}, { async readPublished() { reads++; return undefined; } }, null);
			const plan = await turnTools(turn).get("tunmeng_plan")!.execute("plan", {
				kind: question === "想摊低成本" ? "decision" : "direct", scenes: [], codes: ["sz002881"], time: "current",
			});
			const text = plan.content[0].text;
			assert.ok(!plan.isError, text);
			if (question === "只查报价") assert.doesNotMatch(text, /已发布基线|tunmeng_fundamentals|tunmeng_news/);
			else {
				assert.match(text, /tunmeng_fundamentals/);
				assert.match(text, /tunmeng_news/);
			}
		}
		assert.equal(reads, 2);
	} finally { CFG.westock = previous; }
});

test("决策计划注入基线行并交付分组答复（离线 WeStock）", { timeout: 30_000 }, async () => {
	const directory = await fixture([{ name: fileName(day), body: doc({ gaps: [{ item: "分部盈利明细", quote: "原文摘录" }] }) }]);
	const previous = CFG.westock;
	CFG.westock = { executable: "shi-nonexistent-westock" };
	try {
		const turn = createShiExtension({
			scope: "test-baseline", text: "sz002881 现在能买吗，列出全部依据", time: Date.parse("2026-12-15T08:00:00Z"), noteDirectory: directory,
		}, createLocalBaselineReader(directory), null);
		const tools = turnTools(turn);
		const planned = await tools.get("tunmeng_plan")!.execute("t1", { kind: "decision", scenes: ["valuation"], codes: ["sz002881"], time: "current" });
		assert.match(planned.content[0].text, /屯蒙已发布内部基线｜sz002881｜版本 v2\.0/);
		assert.match(planned.content[0].text, /\| B1\.2 \| sz002881/);
		assert.match(planned.content[0].text, /基线缺口：分部盈利明细/);
		const submitted = await tools.get("tunmeng_submit")!.execute("t2", { structured: {
			facts: [{ row: "B1.2", field: "合理价值区间" }, { row: "B1.3", field: "触发条件" }],
			analysis: [{ section: "关注条件", text: "先观察毛利率能否守住基准情景的要求。", evidence: [{ row: "B1.3", field: "触发条件" }] }],
			gaps: ["本轮行情未取得，交易差额待复算。"],
		} });
		assert.ok(!submitted.isError, submitted.content[0].text);
		assert.ok(turn.answered);
		const result = turn.finish();
		assert.match(result.text, /\*\*已发布内部基线\*\*/);
		assert.match(result.text, /sz002881 · v2\.0 · 发布于 2026-12-15 · 证据截至 2026-12-15/);
		assert.equal(result.text.match(/v2\.0/g)?.length, 1);
		assert.doesNotMatch(result.text, /原文摘录/);
		assert.match(result.text, /19\.56-27\.56/);
		assert.match(result.text, /交易差额待复算/);
		assert.deepEqual(result.codes, ["sz002881"]);
	} finally {
		CFG.westock = previous;
		await rm(directory, { recursive: true, force: true });
	}
});
