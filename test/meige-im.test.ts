import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createShiExtension, type PriorTurn } from "../src/agent/extension.ts";
import { entryQuestion } from "../src/agent/reply/brief.ts";
import { subjectIntent } from "../src/agent/subject.ts";
import { frozenMarket } from "./fixtures/movement.ts";
import type { ConsultEvent } from "../src/core/consult-runs.ts";

const questions: string[] = JSON.parse(readFileSync(new URL("fixtures/meige/im-seven.json", import.meta.url), "utf8"));
const code = "sz002881", hk = "hk03268", day = "2026-12-18";
const prior = { user: questions[5], answer: "无法确认获利回吐。", codes: [code], subjectName: "美格智能" };
const table = (names: string, ...rows: string[]) => [names, names.split(" ").map(() => "---").join(" "), ...rows]
	.map(line => "| " + line.split(" ").join(" | ") + " |").join("\n");
const summary = [
	table("code date currency 情景 合理价值区间 成立条件",
		"sz002881 2026-12-17 CNY S2基准增长 19.57-27.57元/股 海外业务增长",
		"sz002881 2026-12-17 CNY S3高增长 35.47-52.62元/股 光模块放量"),
	table("code date 核验 类型 窗口 触发条件",
		"sz002881 2026-12-17 C1 预警 2027Q1季报 2027Q1综合毛利率跌破16.0%",
		"sz002881 2026-12-17 C2 验证 年报及季报 2026年全年海外营收同比增速高于80%、2027Q1综合毛利率不低于17.5%"),
].join("\n\n");

async function fixture(t: TestContext) {
	const m = frozenMarket();
	t.after(m.restore);
	const noteDirectory = await mkdtemp(join(tmpdir(), "meige-seven-"));
	t.after(() => rm(noteDirectory, { force: true, recursive: true }));
	Object.assign(m.tables, {
		tunmeng_market_search: table("code name sectorCategory", "hk03268 美格智能 ", "sz002881 美格智能 ",
			"sz399001 深证成指 ", "pt01801770 通信 申万一级行业清单"),
		profile: table("code name industry business introduction",
			"sz002881 美格智能 通信 无线通信模组及解决方案。产品包括智能模组和数传模组。产品应用于车联网和无线宽带。 -",
			"hk03268 美格智能 资讯科技业 一般经营项目:工商注册范围 公司的主营业务是算力及通信模组。"),
		tunmeng_market_quotes: table("code name time price prev_close change_percent volume_ratio",
			"sz002881 美格智能 2026-12-18 40.78 43.05 -5.27 3.13",
			"sz399001 深证成指 2026-12-18 9989 10000 -0.11 1.2",
			"pt01801770 通信 2026-12-18 980 1000 -2 1.1"),
		tunmeng_movement_compare: table("code date last low high change_pct",
			"sz002881 2026-12-18T11:30:00 40.78 40.72 40.81 0",
			"sz399001 2026-12-18T11:30:00 9989 9985 9990 0",
			"pt01801770 2026-12-18T11:30:00 980 978 982 0"),
		kline: table("code date last change_pct", "sz002881 2026-12-17 43.05 9.98978", "sz002881 2026-12-18 40.78 -5.27"),
		tunmeng_news: table("time title", "2026-12-18T10:52:16 美格智能短线获利盘集中兑现"),
		trade_calendar: table("date isTrading", "2026-12-18 是"),
		finance: table("code EndDate NPParentCompanyYOY NetOperateCashFlow GrossIncomeRatio",
			"sz002881 2026-09-30 65.1878 -211000000 17.8978"),
	});
	const events: ConsultEvent[] = [];
	let id = 0;
	const turn = (text: string, previous?: PriorTurn, data = summary) => {
		const session = createShiExtension({ text, scope: noteDirectory, messageId: "meige-im-" + ++id,
			prior: previous, noteDirectory, time: Date.parse(day + "T04:00:00Z") },
			{ async readPublished() { return {code, version:"v2.1", publishedOn:"2026-12-17", evidenceThrough:"2026-12-17",shareableSummary:data}; } },
			{ id: "im-seven", record(e) { events.push(e); }, setOutcome() {}, finish() {} });
		type Tool = { name: string; execute(id: string, args: unknown): Promise<{ isError?: boolean; content: { text: string }[] }> };
		const tools = new Map<string, Tool>();
		session.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
		const call = (name: string, params: object) => tools.get("tunmeng_" + name)!.execute(name, params);
		const plan = () => call("plan", { time: "current", kind: "decision", codes: [code], scenes: ["valuation", "timing", "drawdown"] });
		return { session, call, plan };
	};
	return { ...m, events, turn };
}

test("买入意图统一处理口语和回调背景，代词承接与新股切换分开核对", () => {
	for (const text of [questions[6], "现在能买了吗？", "今天跌这么多，现在能买吗？", "跌了这么多，可以入手了吗？",
		"回调之后值得买吗？", "那现在是不是机会？", "跌到这个位置可以买吗？", "今天跌了这么多，还值得买吗？", "跌了，能买了吗？"]) {
		assert.ok(entryQuestion(text), text);
		assert.deepEqual(subjectIntent({ text, prior, scope: "" }).inherited, [code], text);
	}
	for (const text of ["为什么今天跌，现在能买吗？", "今天跌了，明天能买吗？", "年报后能买吗？", "和海立相比，能买吗？",
		"成本四十，加仓吗？", "股价到30元可以入手吗？", "现在能买吗，列出全部依据", "今天跌这么多，详细分析现在能买吗？"])
		assert.ok(!entryQuestion(text), text);
	for (const text of ["海立股份跌了这么多，现在能买了吗", "海立股份今天跌了这么多，现在可以买入了吗？",
		"海立股份跌到这个位置可以买吗？","海立股份调整后能买了吗？","海立股份可以入手吗？"]) {
		assert.ok(entryQuestion(text),text);
		const intent = subjectIntent({text,prior,scope:""});
		assert.deepEqual(intent.names,["海立股份"],text);
		assert.deepEqual(intent.inherited,[],text);
	}
});

test("美格智能钉钉七轮连续咨询，恢复被拒的理由、观察条件，重复追问补行业与前一天，买入不升级归因", async t => {
	const m = await fixture(t);
	let previous: PriorTurn | undefined;
	const answers: string[] = [];
	for (const [i, text] of questions.entries()) {
		const {session, call, plan} = m.turn(text, previous);
		m.calls.length = m.events.length = 0;
		await session.tryFollowup(AbortSignal.timeout(3000));
		if (i === 0 || i === 6) {
			const p = await plan();
			assert.ok(!p.isError, p.content[0].text.slice(0, 180));
			assert.ok(m.events.some(e=>e.event==="brief_evidence"), text);
			assert.ok(!m.calls.some(v=>["chip","forecast","consensus","report_list","risk"].includes(v)), text);
			const price = {row: p.content[0].text.match(/\| (E\d+\.\d+) \| sz002881 .*price=/)?.[1],field:"price"};
			assert.ok(price.row);
			await call("submit", { structured:{stance:"偏谨慎",analysis:[
				{section:"结论",text: i === 0 ? "建议先等业绩验证，不急于买入。" : "回调挤的是概念炒作的泡沫。",evidence:[price]},
				{section:"理由",text: "现价已超过基准增长情景区间。",evidence:[price]},
				{section:"下一步",text:"看下一份年报{{1}}。",evidence:[{...price,field:"missing"}]},
				{section:"代价",text:"现在股价{{1}}仍高于基准情景区间{{2}}。",evidence:[price,{row:"B1.1",field:"合理价值区间"}]},
			]}});
			if (!session.answered) {session.beginRepair(); session.finishPartial();}
		} else assert.ok(session.answered, text);
		if (i === 3 || i === 4 || i === 5)
			assert.ok(m.events.some(e=>e.event === "market_read" && e.tool === "tunmeng_market_search" && e.cached));
		const r=session.finish();
		assert.deepEqual(r.codes, [i===3 ? hk : code], text);
		assert.doesNotMatch(r.text,/炒作泡沫|概念炒作|获利盘集中兑现|listedDate|工商注册|WeStock|field_missing|E\d+\.\d+/);
		r.commit();
		previous={user:text,answer:r.text,codes:r.codes,subjectName:r.subjectName};
		answers.push(r.text);
	}
	for(const i of [0,6]) {
		const text=answers[i];
		assert.match(text,/为什么这样判断[\s\S]*40\.78[\s\S]*27\.57[\s\S]*13\.21[\s\S]*47\.9%/);
		assert.match(text,/35\.47.*52\.62/);
		assert.match(text,/65\.19%.*-2\.11 亿元/);
		assert.match(text,/接下来看什么[\s\S]*80%[\s\S]*17\.5%[\s\S]*16\.0%[\s\S]*选错的代价/);
		assert.doesNotMatch(text.split("选错的代价").at(-1)!,/19\.57|27\.57/);
	}
	assert.match(answers[1], /未指定|没有指定/);
	assert.match(answers[2], /模组.*车联网/);
	assert.match(answers[3], /03268\.HK.*算力/);
	assert.match(answers[4], /5\.16 个百分点[\s\S]*默认按 A 股/);
	assert.match(answers[5], /通信.*2%/);
	assert.match(answers[5], /2026-12-17.*9\.99%/);
	assert.doesNotMatch(answers[5]+answers[6],/默认按 A 股/);
	assert.match(answers[6], /买入|不急|先等/);
});

test("盘面转决策后仍需拦截交易动机断言，补修超时只显示可核实内容", async t => {
	const m=await fixture(t);
	for (const text of ["回调挤的是概念炒作的泡沫。","下跌是短线获利盘集中兑现。","今天回调只是获利回吐。"]) {
		const s=m.turn(questions[6], prior);
		const p=await s.plan();
		const row=p.content[0].text.match(/\| (E\d+\.\d+) \| sz002881 .*price=/)?.[1];
		assert.ok(row);
		const bad=await s.call("submit",{structured:{stance:"偏积极",analysis:[
			{section:"结论",text,evidence:[{row,field:"price"}]},
		]}});
		assert.ok(bad.isError);
		assert.ok(m.events.some(e=>e.event==="reply_check" && e.codes.includes("unsupported_cause")));
		s.session.beginRepair();
		s.session.finishPartial();
		const result=s.session.finish();
		assert.ok(result.partial);
		assert.match(result.text,/为什么这样判断[\s\S]*13\.21 元[\s\S]*接下来看什么/);
		assert.doesNotMatch(result.text,/🟢|炒作|获利盘|回吐/);
	}
});

test("买入速览可只交模型判断，使用当轮价格，已交付的同日判断才参与追问", async t => {
	const m=await fixture(t);
	for (const i of [0,6]) {
		if (i) m.tables.tunmeng_market_quotes=m.tables.tunmeng_market_quotes.replace("40.78","40.13").replace("-5.27","-6.78");
		const s=m.turn(questions[i], i ? {...prior,answer: day + " 下跌原因未证实。"} : undefined);
		const plan=await s.plan();
		assert.match(plan.content[0].text, /程序已核实并绑定证据/);
		assert.ok(!m.calls.some(k=>["valuation","forecast","profile","chip","tunmeng_market"].includes(k)));
		const submitted=await s.call("submit",{structured:{stance:"偏谨慎"}});
		assert.ok(!submitted.isError, submitted.content[0].text);
		const r=s.session.finish();
		assert.ok(!r.partial, r.text);
		assert.match(r.text,/暂不急于买入[\s\S]*为什么这样判断[\s\S]*接下来看什么[\s\S]*选错的代价/);
		if (i) {
			assert.match(r.text,/判断一致[\s\S]*40\.13 元.*12\.56 元/);
			assert.doesNotMatch(r.text,/40\.78|炒作|获利盘/);
		}
		r.commit();
	}
	assert.equal(m.calls.filter(k=>k==="tunmeng_market_quotes").length,2);
});

test("过期报价、币种不一致、范围冲突和错股都不能仅凭信号生成买入结论", async t => {
	const m=await fixture(t);
	const original=m.tables.tunmeng_market_quotes;
	for (const [quotes, baseline] of [
		[original.replaceAll(day, "2026-12-17"), summary],
		[original, summary.replaceAll("CNY", "HKD")],
		[original, summary.replaceAll("sz002881","sh600089")],
		[original, summary.replace("19.57-27.57","27.57-19.57")],
		[original, summary.replace("S3高增长","S2基准增长")],
	]) {
		m.tables.tunmeng_market_quotes=quotes;
		const s=m.turn(questions[0],undefined,baseline);
		assert.doesNotMatch((await s.plan()).content[0].text,/程序已核实并绑定证据/);
		assert.ok((await s.call("submit",{structured:{stance:"偏积极"}})).isError);
		s.session.finishPartial();
		assert.doesNotMatch(s.session.finish().text,/🟢|可以关注买入机会|13\.21 元/);
	}
});

test("真实回放中财报短暂失败只重试一次，不复用跨期现金流，不重复读取报价", async t => {
	const m=await fixture(t);
	m.failOnce.add("finance");
	m.tables.finance=table("code EndDate NPParentCompanyYOY NetOperateCashFlow GrossIncomeRatio",
		"sz002881 2026-09-30 65.1878 - 17.8978", "sz002881 2026-06-30 - -211000000 16.5");
	const s=m.turn(questions[6],prior);
	await s.plan();
	assert.equal(m.calls.filter(x=>x==="finance").length,2);
	assert.equal(m.calls.filter(x=>x==="tunmeng_market_quotes").length,1);
	await s.call("submit",{structured:{stance:"偏谨慎"}});
	const answer=s.session.finish();
	assert.ok(!answer.partial);
	assert.doesNotMatch(answer.text,/同期经营现金流|2\.11 亿元/);
});

test("过时报价和孤立的交易判断不生成当前买入信号", async t => {
	const m=await fixture(t);
	m.tables.tunmeng_market_quotes=m.tables.tunmeng_market_quotes.replaceAll(day,"2026-12-17");
	const s=m.turn(questions[0]);
	const p=await s.plan();
	const row=p.content[0].text.match(/\| (E\d+\.\d+) \| sz002881 .*price=/)?.[1];
	assert.ok(row);
	await s.call("submit",{structured:{stance:"偏积极",analysis:[
		{section:"结论",text:"建议立即买入，现价{{1}}。",evidence:[{row,field:"price"}]},
	]}});
	s.session.finishPartial();
	const result=s.session.finish();
	assert.ok(result.partial);
	assert.match(result.text,/没有核实当日报价/);
	assert.doesNotMatch(result.text,/🟢|立即买入|40\.78/);
});
