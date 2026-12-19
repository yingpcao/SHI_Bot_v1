import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Value } from "typebox/value";
import { createLocalBaselineReader } from "../src/agent/baseline.ts";
import { createShiExtension, type PriorTurn } from "../src/agent/extension.ts";
import { createConsultationRecord } from "../src/agent/notes.ts";
import { movementPlan, type Plan } from "../src/agent/routes.ts";
import { indexedEvidence, verifyReply } from "../src/agent/structured-reply.ts";
import { newSince, checkNewClaims } from "../src/agent/reply/events.ts";
import { thresholdIntent } from "../src/agent/reply/threshold-followup.ts";
import { frozenMarket } from "./fixtures/movement.ts";

const root = fileURLToPath(new URL("fixtures/deye/", import.meta.url));
const questions: string[] = JSON.parse(readFileSync(join(root, "questions.json"), "utf8"));
const code = "sh605117", date = "2026-12-17", scope = "deye-offline";
const baseline = createLocalBaselineReader(root);
const proposal: Plan = { kind: "direct", time: "current", codes: [code], scenes: ["drawdown"] };
const plan: Plan = { ...proposal, kind: "decision" };
const fire = "德业股份：关于全资子公司发生火灾的公告";
const peer = "德业股份之后，又一储能上市公司发生火情，系宁德时代、比亚迪供应商";
const notices = "| time | title |\n| --- | --- |\n| 2026-12-11 00:00:00 | " + fire + " |";
const news = "| time | title |\n| --- | --- |\n| 2026-12-16 21:22:31 | " + peer + " |";
const finance = [
	"| EndDate | NPParentCompanyOwners | GrossIncomeRatio |",
	"| --- | --- | --- |",
	"| 2026-09-30 | 4272194239.10 | 36.4533 |",
	"",
	"| EndDate | CashEquivalents | InterestBearDebt |",
	"| --- | --- | --- |",
	"| 2026-09-30 | 6146180660.70 | 1546994164.06 |",
	"",
	"| EndDate | NetOperateCashFlow | NetInvestCashFlow |",
	"| --- | --- | --- |",
	"| 2026-09-30 | 7116875989.99 | -4348586581.92 |",
].join("\n");
const quotes = "| code | name | time | price | chg_5d |\n| --- | --- | --- | --- | --- |\n| sh605117 | 德业股份 | 2026-12-16 | 63.47 | -7.06 |";
const ref = (row: string, field: string) => ({ row, field });

test("德业股份七轮连续咨询，决策优先、事故与财务边界、无门槛不评级、变化与两份历史依据", async t => {
	const market = frozenMarket();
	t.after(market.restore);
	Object.assign(market.tables, { finance, notice_list: notices, tunmeng_news: news, tunmeng_market_quotes: quotes,
		tunmeng_market_search: quotes, kline: "", flow: "" });
	const noteDirectory = await mkdtemp(join(tmpdir(), "shi-deye-"));
	t.after(() => rm(noteDirectory, { recursive: true, force: true }));
	const read = () => createConsultationRecord({ scope, message: "", directory: noteDirectory }).read(code);
	let prior: PriorTurn | undefined;
	let n = 0;
	const step = async (q: string, partial = false) => {
		const deep = q.startsWith("/consult "), text = q.replace(/^\/consult /, "");
		const time = Date.parse(date + "T00:00:00Z") + (++n) * 60_000;
		const turn = createShiExtension({ scope, text, deep, time, noteDirectory, prior }, baseline, null);
		type Tool = { name: string; parameters: any; execute(id: string, args: object):
			Promise<{ isError?: boolean; content: { text: string }[] }> };
		const tools = new Map<string, Tool>();
		turn.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
		const call = async (name: string, args: object, error = false) => {
			const tool = tools.get("tunmeng_" + name)!;
			assert.ok(Value.Check(tool.parameters, args));
			const result = await tool.execute(name, args);
			assert.equal(!!result.isError, error, result.content[0].text.slice(0, 300));
			return result.content[0].text;
		};
		await turn.tryFollowup(AbortSignal.timeout(3000));
		if (n <= 3) {
			if (!prior) await call("market_search", { keyword: "德业" });
			const result = await call("plan", n === 1 ? { ...proposal, benchmarks: ["sh000001"] } : proposal);
			assert.match(result, deep ? /B · 深度分析/ : /A · 操盘速览/);
			assert.match(result, /事故影响复核/);
			const evidence = JSON.parse(result.match(/证据用 (\[.*?\])。/)![1]);
			await call("submit", { structured: { analysis: [
				{ section: "结论", text: "先核对停产范围再判断是否减仓。", evidence },
			] } });
		} else if (n === 8) {
			// Simulate a delivered excerpt. The concurrent draft and invalid statement must not be committed.
			const result = await call("plan", plan);
			const row = result.split("\n").find(l => l.startsWith("| E") && l.includes(peer))!.split("|")[1].trim();
			await call("consultation_notes", { action: "update", symbol: code, facts: [{ key: "draft", quote: text }] });
			await call("submit", { structured: { analysis: [
				{ section: "结论", text: "这条同行报道仅为背景。{{1}}", evidence: [ref(row, "title")] },
				{ section: "理由", text: "来源错误{{1}}", evidence: [ref(row, "bad")] },
			] } }, true);
			turn.finishPartial();
		} else assert.ok(turn.answered, "追问应直接完成，不启动模型 " + q);
		const response = turn.finish();
		assert.ok(response.answered);
		assert.equal(!!response.partial, partial);
		assert.deepEqual(response.codes, [code]);
		response.commit();
		prior = { user: text, answer: response.text, codes: response.codes };
		return response.text;
	};
	const first = await step(questions[0]);
	assert.match(first, /减仓[\s\S]*近期走势[\s\S]*近 5 日涨跌幅 -7.06%/);
	assert.doesNotMatch(first, /死了|伤亡|核心产能/);
	assert.match(await step(questions[1]), /减仓[\s\S]*替代生产/);
	const deep = await step(questions[2]);
	assert.match(deep, /42.72 亿元[\s\S]*71.17 亿元[\s\S]*未按本次公告重估/);
	for (const value of ["-41.20%", "-26.30%", "+9.86%", "+45.96%", "+64.68%", "+126.41%"]) assert.ok(deep.includes(value));
	assert.match(deep, /兑现后[\s\S]*若延后[\s\S]*若落空/);
	market.calls.length = 0;
	const probability = await step(questions[3]);
	assert.match(probability, /未列出年报经营现金流的独立达标线[\s\S]*经营现金流净额为 \*\*71.17 亿元[\s\S]*现金及现金等价物为 \*\*61.46 亿元/);
	assert.doesNotMatch(probability, /中等|偏高|偏低|可覆盖/);
	const change = await step(questions[4]);
	assert.match(change, /维持不变/);
	assert.doesNotMatch(change, /新线索|供应商|中等/);
	assert.doesNotMatch(change, /WeStock|已发布内部基线/i);
	assert.ok(change.split("本分析基于")[0].length < 200);
	assert.deepEqual(market.calls.sort(), ["finance", "finance", "notice_list", "notice_list"]);
	assert.match(await step(questions[5]), /上次完整决策依据.*08:05:00[\s\S]*维持不变/);
	const old = await step(questions[6]);
	assert.match(old, /上次概率判断依据.*08:04:00[\s\S]*独立达标线[\s\S]*保险赔付/);
	assert.equal(market.calls.length, 4);
	assert.equal(read().decision?.probability, false);
	const decision = read().decision;
	assert.match(await step("这条同行新闻会影响德业吗", true), /同行报道/);
	assert.deepEqual(read().decision, decision);
	assert.ok(read().shown?.some(e => e.title === peer && e.firstShown.endsWith("00:08:00.000Z")));
	assert.deepEqual(read().facts, {});
	assert.equal(createConsultationRecord({ scope: "other", message: "", directory: noteDirectory }).read(code).shown, undefined);
	market.tables.notice_list = notices + "\n| 2026-12-17 08:08:30 | 火灾损失和复产进展公告 |\n| 2026-12-17 16:00:00 | 未来复产公告 |";
	const update = await step(questions[4]);
	assert.match(update, /新的相关公告[\s\S]*复产进展公告/);
	assert.doesNotMatch(update, /维持不变|未来复产公告/);
	market.tables.notice_list = "";
	assert.match(await step(questions[4], true), /覆盖不足/);
	assert.equal(await step(questions[6]), old);
});

test("口语操作优先，排除纯盘面，不把别的股票或任意事件送入快速复核", () => {
	for (const intention of ["先抛了躲一躲", "先离场", "先卖出", "先减仓", "先撤"]) {
		const routed = movementPlan(proposal, questions[0].replace("先抛了躲一躲", intention), date);
		assert.equal(routed.kind, "decision");
		assert.equal(routed.compare, "recent");
	}
	assert.equal(movementPlan(plan, "只解读近期走势，不问操作", date).movement, "recent");
	assert.equal(movementPlan(plan, "为什么大股东抛售后股价下跌", date).movement, "today");
	assert.equal(thresholdIntent(questions[3], "另一只股票的走势"), undefined);
	assert.equal(thresholdIntent("另一家公司" + questions[3], fire), undefined);
});

test("同一事实不允许换定性评级，现金余额与流量分别绑定，旧新闻不能变成新增证据", () => {
	const data = indexedEvidence({ tool: "tunmeng_fundamentals", view: "finance", codes: [code], text: finance }, "E1").rows;
	const events = indexedEvidence({ tool: "tunmeng_news", codes: [code], text: news }, "E2").rows;
	const rows = new Map([...data, ...events].map(row => [row.id, row]));
	const check = (text: string, row = "E1.3", field = "NetOperateCashFlow") =>
		verifyReply({ analysis: [{ section: "结论", text, evidence: [ref(row, field)] }] }, rows, plan, date, {items: [], user: questions[3]});
	for (const direction of ["偏低", "中等", "偏高"]) {
		assert.equal(check("兑现可能性评为" + direction + "，现金流{{1}}").issues[0].code, "probability_basis");
		assert.equal(check("维持上次方向性评级（" + direction + "）").issues[0].code, "probability_basis");
	}
	assert.equal(check("现金流 {{1}}", "E1.2", "CashEquivalents").issues[0].code, "metric_mismatch");
	assert.equal(check("期末现金及现金等价物为{{1}}").issues[0].code, "metric_mismatch");
	assert.equal(check("现金流{{1}}足以覆盖灾后修复支出").issues[0].code, "unsupported_cause");
	assert.match(check("{{指标1}}", "E1.2", "InterestBearDebt").analysis[0].text, /有息负债 15.47 亿元/);
	assert.match(check("{{指标1}}", "E1.3", "NetInvestCashFlow").analysis[0].text, /投资活动现金流净额 -43.49 亿元/);
	const prior = {code, date, conclusion:"上次判断", references:"", at: "2026-12-17T00:00:00.000Z"};
	const old = check("本轮新增一条线索{{1}}", "E2.1", "title");
	const title = old.analysis[0].facts[0];
	const seen = [{title: peer, published: title.time!, firstShown: prior.at, source: "资讯"}];
	const now = Date.parse(prior.at) + 60000;
	checkNewClaims(old, prior, [], now);
	assert.equal(old.issues[0].code, "stale_event");
	assert.equal(newSince({...title,time:"2026-12-17 08:00:30"}, prior, seen, now), false);
	assert.equal(newSince({...title,time:"2026-12-17 08:00:30"}, prior, [], now), true);
});
