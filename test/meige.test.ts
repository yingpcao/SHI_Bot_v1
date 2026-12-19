import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { createLocalBaselineReader } from "../src/agent/baseline.ts";
import { consult } from "../src/agent/consult.ts";
import { createShiExtension, type PriorTurn } from "../src/agent/extension.ts";
import { annualRule, compareAnnualReport } from "../src/agent/annual.ts";
import { thesisReview, thesisSchema, type DecisionContext } from "../src/agent/decision.ts";
import { indexedEvidence } from "../src/agent/structured-reply.ts";
import { selectProfile } from "../src/agent/reply/policy.ts";
import { loadReplyTemplates } from "../src/agent/reply/templates.ts";
import { frozenMarket } from "./fixtures/movement.ts";

const root = fileURLToPath(new URL("fixtures/meige/", import.meta.url));
const file = (name: string) => readFileSync(join(root, name), "utf8").trim();
const questions: string[] = JSON.parse(file("questions.json"));
const code = "sz002881",
	sector = "pt01801102",
	index = "sz399001",
	date = "2026-12-16";
const baseline = createLocalBaselineReader(root);
const notice = "| time | title |\n| --- | --- |\n| 2026-12-03 17:48:32 | 美格智能：证券变动月报表 |";
const plan = { kind: "decision", time: "current", scenes: ["valuation"], codes: [code] } as const;
const ref = (row: string, field: string) => ({ row, field });
function setup() {
	const market = frozenMarket();
	const csv = file("minutes.csv").split(/\r?\n/);
	const markdown = csv.map((line) => "| " + line.split(",").join(" | ") + " |");
	markdown.splice(1, 0, "| --- | --- | --- | --- | --- |");
	Object.assign(market.tables, {
		tunmeng_market_quotes: file("quotes.md"),
		tunmeng_market_search: file("quotes.md"),
		tunmeng_news: "",
		flow: "",
		kline: "",
		finance:
			file("cashflow.md") +
			"\n\n| EndDate | NPParentCompanyOwners | NPParentCompanyYOY |\n| --- | --- | --- |\n| 2026-09-30 | 186943283.75 | 65.1878 |",
		notice_list: notice,
		tunmeng_movement_compare: markdown.join("\n"),
	});
	return market;
}
const scenarioArgs = (row: string, check: string) => ({
	thesis: "检验全年经营现金流是否转正",
	support: ref(row, "GoodsSaleServiceRenderCash"),
	counter: ref(row, "NetOperateCashFlow"),
	check: ref(check, "触发条件"),
	confirm: "复核回款",
	delay: "全年净流出视为延后",
	fail: "全年净流出视为落空",
});

test("美格智能钉钉六轮连续回归，实际计划、工具校验、交付提交和按需回看", async (t) => {
	const market = setup();
	t.after(market.restore);
	const noteDirectory = await mkdtemp(join(tmpdir(), "shi-meige-"));
	t.after(() => rm(noteDirectory, { recursive: true, force: true }));
	const scope = "offline-meige";
	let prior: PriorTurn | undefined;
	let n = 0;
	const step = async (input: string) => {
		const deep = input.startsWith("/consult ");
		const text = input.replace(/^\/consult /, "");
		const request = { text, deep, scope, time: Date.parse(date + "T12:00:00Z") + n++ * 60000, noteDirectory, prior };
		const turn = createShiExtension(request, baseline, null);
		type Tool = {
			name: string;
			parameters: any;
			execute(id: string, params: unknown): Promise<{ content: { text: string }[]; isError?: boolean }>;
		};
		const tools = new Map<string, Tool>();
		turn.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
		const call = async (name: string, args: object) => {
			const tool = tools.get("tunmeng_" + name)!;
			assert.ok(Value.Check(tool.parameters, args), name);
			const response = await tool.execute(name, args);
			assert.ok(!response.isError, response.content[0].text.slice(0, 400));
			return response.content[0].text;
		};
		if (n <= 3) {
			if (!prior) await call("market_search", { keyword: "美格智能" });
			const output = await call(
				"plan",
				n === 3
					? { ...plan, benchmarks: ["sh000001", sector] }
					: { ...plan, benchmarks: [index, sector], scenes: ["drawdown", "valuation"] },
			);
			const row = (value: string) => {
				const line = output.split("\n").find((l) => /^\| [EB]\d+\./.test(l) && l.includes(value));
				assert.ok(line, value);
				return line.split("|")[1].trim();
			};
			const submit = (analysis: object[]) => call("submit", { structured: { analysis } });
			if (n === 1) {
				assert.match(output, /A · 操盘速览/);
				await submit([
					{
						section: "结论",
						text: "观察年报回款，现价{{1}}位于高增长区间{{2}}。",
						evidence: [ref(row("美格智能 | 2026-12-16 | 39.14"), "price"), ref(row("35.47-52.61"), "合理价值区间")],
					},
					{
						section: "理由",
						text: "最后记录上涨{{1}}，深证成指上涨{{2}}。",
						evidence: [
							ref(row("美格智能 | 2026-12-16 15:00"), "minute_pct"),
							ref(row("深证成指 | 2026-12-16 15:00"), "minute_pct"),
						],
					},
				]);
			} else if (n === 2) {
				assert.match(output, /D · 盘面解读/);
				await submit([
					{
						section: "结论",
						text: "个股上涨{{1}}，低于通信设备板块的{{2}}。",
						evidence: [
							ref(row("美格智能 | 2026-12-16 15:00"), "minute_pct"),
							ref(row("通信设备 | 2026-12-16 15:00"), "minute_pct"),
						],
					},
					{
						section: "风险",
						text: "仅凭同向走势无法确认上涨原因。",
						evidence: [ref(row("美格智能 | 2026-12-16 15:00"), "minute_pct")],
					},
				]);
			} else {
				assert.match(output, /B · 深度分析/);
				assert.match(output, /已自动完成盈利与现金流假设核验/);
				await submit([
					{
						section: "结论",
						text: "先看年报回款，现价{{1}}。",
						evidence: [ref(row("美格智能 | 2026-12-16 | 39.14"), "price")],
					},
				]);
			}
		} else {
			await turn.tryFollowup(AbortSignal.timeout(2000));
			assert.ok(turn.answered, "应走本地路径 " + text);
		}
		const response = turn.finish();
		assert.ok(response.answered && !response.partial);
		response.commit();
		prior = { user: text, answer: response.text, codes: response.codes };
		assert.deepEqual(response.codes, [code]);
		return response.text;
	};
	assert.match(await step(questions[0]), /39.14 元[\s\S]*1.61%[\s\S]*0.32%/);
	assert.match(await step(questions[1]), /1.61%[\s\S]*3.44%[\s\S]*无法确认/);
	const deep = await step(questions[2]);
	assert.match(deep, /归母净利润 \*\*1.87 亿元\*\*[\s\S]*-50.03% 至 -29.59%[\s\S]*\+34.41%[\s\S]*211,355,747.38 元/);
	assert.equal(deep.match(/若延后/g)?.length, 1);
	assert.doesNotMatch(deep, /净流出视为延后/);
	market.calls.length = 0;
	const probability = await step(questions[3]);
	assert.match(
		probability,
		/转正难度较大[\s\S]*3.97 倍[\s\S]*2025 年第四季度为 -883.63 万元[\s\S]*2024 年第四季度为 -8822.61 万元/,
	);
	assert.doesNotMatch(probability, /\d+%–\d+%|选错的代价|若延后/);
	const unchanged = await step(questions[4]);
	assert.match(unchanged, /现金流判断维持不变/);
	assert.doesNotMatch(unchanged, /最新公告停在|证券变动月报表|选错的代价/);
	assert.equal(unchanged.match(/39.14/g)?.length, 1);
	assert.equal(market.calls.length, 6);
	const receipt = await step(questions[5]);
	assert.match(receipt, /上次完整决策依据[\s\S]*-211355747.38/);
	const old = await step("查看上次概率依据");
	assert.match(old, /上次概率判断依据[\s\S]*2025-12-31/);
	assert.equal(market.calls.length, 6);
	market.tables.notice_list += "\n| 2026-12-16 20:05:00 | 客户回款进展公告 |";
	const changed = await step(questions[4]);
	assert.match(changed, /新的相关公告/);
	assert.doesNotMatch(changed, /维持不变/);
	const direct = await consult(
		{ text: "查看上次概率依据", scope, prior, noteDirectory, time: Date.parse(date + "T13:00:00Z") },
		{ run: null, timeoutMs: 500 },
	);
	assert.equal(direct.text, old);
	const other = await consult(
		{ text: "查看上次概率依据", scope: "other", prior, noteDirectory, time: Date.parse(date + "T13:00:00Z") },
		{ run: null, timeoutMs: 500 },
	);
	assert.doesNotMatch(other.text, /211355747|2025-12-31/);
	market.tables.finance = "没有匹配资料";
	const missing = await consult(
		{ text: questions[3], scope, prior, noteDirectory, time: Date.parse(date + "T13:00:00Z") },
		{ baseline, run: null, timeoutMs: 1000 },
	);
	assert.ok(missing.partial);
	missing.commit();
	const after = await consult(
		{ text: "查看上次概率依据", scope, prior, noteDirectory, time: Date.parse(date + "T13:05:00Z") },
		{ run: null, timeoutMs: 500 },
	);
	assert.equal(after.text, old);
});

async function annualContext() {
	const { shareableSummary, ...publication } = (await baseline.readPublished(code, date))!;
	const base = indexedEvidence(
		{ tool: "tunmeng_research_read", codes: [code], text: shareableSummary, publication },
		"B1",
	).rows;
	const check = base.find((r) => r.cells["核验"] === "C4_OCF_2026_NEG")!;
	const finance = indexedEvidence(
		{ tool: "tunmeng_fundamentals", view: "finance", codes: [code], text: file("cashflow.md") },
		"E1",
	).rows;
	const ctx: DecisionContext = {
		code,
		date,
		question: questions[3],
		plan: { ...plan, codes: [code], scenes: ["valuation"] },
		rows: new Map([...base, ...finance].map((r) => [r.id, r])),
	};
	return { ctx, check, finance };
}

test("结构化规则按原值判定负值、零和正值，三季度与错误报告期不能代替年报", async () => {
	const { ctx, check } = await annualContext();
	assert.equal(annualRule(check)?.op, "lt");
	assert.equal(compareAnnualReport(ctx, check)?.met, undefined);
	ctx.date = "2027-04-20";
	const annual = indexedEvidence(
		{
			tool: "tunmeng_fundamentals",
			view: "finance",
			codes: [code],
			text: "| EndDate | NetOperateCashFlow |\n| --- | --- |\n| 2026-12-31 | -0.01 |",
		},
		"E9",
	).rows[0];
	ctx.rows.set(annual.id, annual);
	assert.match(compareAnnualReport(ctx, check)!.status, /触发预警，转正目标落空/);
	annual.cells.NetOperateCashFlow = "0";
	assert.match(compareAnnualReport(ctx, check)!.status, /未触发负值预警，也未转正/);
	annual.cells.NetOperateCashFlow = "0.01";
	assert.match(compareAnnualReport(ctx, check)!.status, /已转正/);
	annual.cells.EndDate = "2025-12-31";
	assert.equal(compareAnnualReport(ctx, check)?.met, undefined);
	check.source.publication!.rules![check.cells["核验"]] = { any: [{ all: [] }] };
	assert.equal(annualRule(check), undefined);
});

test("概率不接受主观数字，保持同证据反向区间也不能改变输出，C1/C2/C3 路由正确", async () => {
	const { ctx, check } = await annualContext();
	const args = scenarioArgs("E1.1", check.id);
	const results = [
		[10, 20],
		[70, 80],
	].map((range) => {
		const input = { ...args, probability: { range, reason: "回款尚未核实", raise: "应收下降", lower: "备货增加" } };
		assert.ok(!Value.Check(thesisSchema, input));
		return thesisReview(ctx, input).at(-1)!.text;
	});
	assert.equal(results[0], results[1]);
	assert.match(results[0], /暂不量化/);
	const templates = loadReplyTemplates();
	assert.deepEqual(
		questions
			.slice(3)
			.map(
				(text) =>
					selectProfile(templates, { scope: "test", text, prior: { codes: [code], user: "咨询", answer: "回答" } }, ctx.plan)
						.mode,
			),
		["followup", "change", "history"],
	);
});
