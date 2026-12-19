import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Value } from "typebox/value";
import { createShiExtension, type PriorTurn } from "../src/agent/extension.ts";
import { createConsultationRecord } from "../src/agent/notes.ts";
import { minuteInput, WESTOCK_TOOLS } from "../src/agent/market/tools.ts";
import { indexedEvidence, lookup } from "../src/agent/structured-reply.ts";
import { subjectIntent } from "../src/agent/subject.ts";
import { businessComparison, sectorIntent } from "../src/agent/sector.ts";

const questions: string[] = JSON.parse(readFileSync(new URL("fixtures/tbea-haili/questions.json", import.meta.url), "utf8"));
const tbea = "sh600089", haili = "sh600619", meige = "sz002881", meigeHK = "hk03268";
const industry = "pt01801730", concept = "pt02C10006", index = "sh000300";
const scope = "cross-stock", date = "2026-12-17";
const previous = { user: questions[2], answer: "特变电工在特高压成分表中。", codes: [tbea] };
const proposal = (codes: string[]) => ({ kind: "decision", scenes: ["timing"], time: "current", codes });
function table(columns: string, data: string[][]) {
	return [columns.split(" "), columns.split(" ").map(() => "---"), ...data].map(row => "| " + row.join(" | ") + " |").join("\n");
}

// Fixture prices and returns are test inputs, not live market data.
async function fixture(t: TestContext) {
	const noteDirectory = await mkdtemp(join(tmpdir(), "shi-subject-"));
	t.after(() => rm(noteDirectory, { recursive: true, force: true }));
	const calls: string[] = [];
	const searches: Record<string, string[][]> = {
		特变电工: [[tbea, "特变电工"]], 海立股份: [[haili, "海立股份"]], "600619": [[haili, "海立股份"]],
		电力设备: [[industry, "电力设备", "申万一级行业清单"]], 特高压: [[concept, "特高压", "聚源产业概念清单"]],
		沪深300: [[index, "沪深300"]],
		美格智能: [[meigeHK, "美格智能"], [meige, "美格智能"]],
		通信: [["pt01801719", "通信", "申万一级行业清单"]],
	};
	const quotes: Record<string, string[]> = {
		[tbea]: [tbea, "特变电工", date, "18.27", "-0.5", "0.44", "0.8"],
		[haili]: [haili, "海立股份", date, "11.20", "1", "3", "1.1"],
		[industry]: [industry, "电力设备", date, "200", "1.2", "3", "1.5"],
		[concept]: [concept, "特高压", date, "2000", "0.62", "1.36", "0.74"],
		[index]: [index, "沪深300", date, "3990", "0.2", "1", "0.9"],
		[meige]: [meige, "美格智能", date, "41.23", "-4.23", "12.44", "1.1"],
		pt01801719: ["pt01801719", "通信", date, "666", "0.42", "6.07", "2.53"],
	};
	const tables: Record<string, string> = {
		constituent: table("code name", [[tbea, "特变电工"]]),
		profile: table("code name business industry", [
			[tbea, "特变电工", "输变电业务、新能源业务及能源业务。", "电力设备"],
			[haili, "海立股份", "压缩机和制冷电机的研发、生产和销售。", "家用电器"],
			[meige, "美格智能", "无线通信模组及解决方案。", "通信"],
		]),
		finance: table("code name EndDate GrossIncomeRatio NPParentCompanyYOY", [
			[haili, "海立股份", "2026-09-30", "14.68", "32.91"],
			[tbea, "特变电工", "2026-09-30", "19.12", "-35.41"],
		]),
	};
	const failedSearches = new Set<string>();
	for (const def of [...WESTOCK_TOOLS, minuteInput]) {
		const original = def.prepare.bind(def);
		t.mock.method(def, "prepare", (raw: unknown) => {
			const call = original(raw);
			if (!call) return;
			const params = call.params;
			return { params, execute: async () => {
				const key = String(params.view ?? def.name);
				const codes = params.codes as string[] ?? [];
				calls.push([key, params.keyword, ...codes].filter(Boolean).join(" "));
				if (failedSearches.has(String(params.keyword))) throw new Error("模拟目录不可用");
				const search = searches[String(params.keyword)] ?? [];
				const data = key === "tunmeng_market_search" ? table(search[0]?.length === 3 ? "code name sectorCategory" : "code name", search) :
					key === "tunmeng_market_quotes" ? table("code name time price change_percent chg_5d volume_ratio", codes.map(c => quotes[c]).filter(Boolean)) :
					tables[key];
				return { content: [{ type: "text", text: data || "数据不足：查询无可用记录。" }], details: {} };
			} };
		});
	}
	const turn = (text: string, prior?: PriorTurn) => {
		const session = createShiExtension({ scope, text, time: Date.parse(date + "T02:00:00Z"), noteDirectory, prior }, undefined, null);
		type Tool = { name: string; parameters: any; execute(id: string, args: object):
			Promise<{ isError?: boolean; content: { text: string }[] }> };
		const tools = new Map<string, Tool>();
		session.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
		const call = async (name: string, args: object = {}, error = false) => {
			const tool = tools.get("tunmeng_" + name)!;
			assert.ok(tool && Value.Check(tool.parameters, args), name);
			const result = await tool.execute(name, args);
			assert.equal(!!result.isError, error, result.content[0].text.slice(0, 250));
			return result.content[0].text;
		};
		return { session, call, prepare: () => session.tryFollowup(AbortSignal.timeout(2500)) };
	};
	const read = (code: string) => createConsultationRecord({ scope, message: "", directory: noteDirectory }).read(code);
	return { turn, calls, tables, searches, quotes, read, failedSearches };
}
const price = (materials: string, code: string) => {
	const row = materials.split("\n").find(l => l.startsWith("| E") && l.includes(code))?.split("|")[1]?.trim();
	assert.ok(row);
	return { row, field: "price" };
};
const conclusion = (text: string, ...evidence: object[]) => ({ structured: { analysis: [{ section: "结论", text, evidence }] } });

test("特变电工 → 主营与板块热度 → 特高压 → 海立股份 → 主营 → 两股比较，六轮使用真实会话传递和提交", async t => {
	const { turn, read, calls } = await fixture(t);
	let prior: PriorTurn | undefined;
	const expected = [[tbea], [tbea], [tbea], [haili], [haili], [haili, tbea]];
	const replies: string[] = [];
	for (const [i, text] of questions.entries()) {
		const { session, call, prepare } = turn(text, prior);
		calls.length = 0;
		await prepare();
		if ([0, 3].includes(i)) {
			if (i === 3) {
				assert.equal(session.prior, undefined);
				assert.match(await call("resolve_subject"), /sh600619/);
				await call("plan", proposal([tbea]), true);
				assert.ok(!calls.some(item => item.includes(tbea)));
			}
			const output = await call("plan", proposal(expected[i]));
			const facts = expected[i].map(c => price(output, c));
			await call("submit", conclusion("先观察，现价{{1}}，盈利还需核对。", ...facts));
		} else {
			assert.ok(session.answered, "无需模型轮次 " + text);
			assert.ok(!calls.some(s => s.startsWith("finance")));
			if (i === 5) assert.deepEqual(calls, ["tunmeng_market_search 特变电工", "profile sh600619 sh600089"]);
		}
		const result = session.finish();
		assert.ok(result.answered && !result.partial, result.text);
		assert.doesNotMatch(result.text, /WeStock|聚源产业概念|行情、报价快照|已发布内部基线/i);
		assert.deepEqual(result.codes, expected[i]);
		result.commit();
		replies.push(result.text);
		prior = { codes: result.codes, user: text, answer: result.text };
	}
	assert.equal(replies.length, 6);
	assert.match(replies[1], /输变电/);
	assert.match(replies[1], /题材.*(?:未|需|不能)/);
	assert.doesNotMatch(replies[1], /特高压/);
	for (const term of ["电力设备", "沪深300", "1.2%", "3%", "量比", "1.5", "0.44%", "跑输"]) assert.ok(replies[1].includes(term), replies[1]);
	assert.match(replies[2], /是的.*特变电工.*特高压/);
	assert.match(replies[2], /特高压[\s\S]*0.62%[\s\S]*1.36%[\s\S]*0.74/);
	assert.doesNotMatch(replies[2], /电力设备|放量走强/);
	assert.doesNotMatch(replies[2], /买入|18.27|合理价值/);
	assert.match(replies[3], /海立股份.*11.20/);
	assert.doesNotMatch(replies[3] + replies[4], /特变电工|sh600089|18.27/);
	assert.match(replies[4], /海立股份.*压缩机/);
	assert.match(replies[5], /\| 海立股份 \| 家用电器 \|.*压缩机[\s\S]*\| 特变电工 \| 电力设备 \|.*输变电/);
	assert.equal(replies[5].match(/压缩机/g)?.length, 1);
	assert.doesNotMatch(replies[5], /归母|241458241|机构|盈利能力/);
	assert.match(read(tbea).decision!.conclusion, /18.27/);
	assert.match(read(haili).decision!.conclusion, /11.20/);
});

test("普通买入重问不复述旧判断，即使模型误调跨轮对照", async t => {
	const { turn, calls } = await fixture(t);
	const initial = turn(questions[0]);
	const data = await initial.call("plan", proposal([tbea]));
	await initial.call("submit", conclusion("等待订单核实，现价{{1}}。", price(data, tbea)));
	const old = initial.session.finish();
	old.commit();
	const current = turn(questions[0], { user: questions[0], answer: old.text, codes: old.codes });
	const materials = await current.call("plan", proposal([tbea]));
	assert.equal(current.session.prior, undefined);
	assert.doesNotMatch(materials, /等待订单核实/);
	assert.match(await current.call("decision_diff"), /直接提交本轮结论/);
	await current.call("submit", conclusion("先观察，报价{{1}}。", price(materials, tbea)));
	assert.doesNotMatch(current.session.finish().text, /等待订单核实|上次判断/);
	assert.ok(!calls.some(c => /^(?:forecast|report_list|consensus)/.test(c)));
});

test("只在用户追问题材时补热度，未确认成分、跨日或明确只问归属时不输出强弱", async t => {
	const { turn, tables, quotes } = await fixture(t);
	const prior = { ...previous, user: questions[1] };
	assert.ok(!sectorIntent(questions[2], "它所在板块的行情怎么样，热了吗？")?.heat);
	assert.ok(!sectorIntent("只问它是不是特高压概念股", questions[1])?.heat);
	quotes[concept][2] = "2026-12-16";
	const stale = turn(questions[2], prior);
	await stale.prepare();
	assert.match(stale.session.finish().text, /成分|名单/);
	assert.doesNotMatch(stale.session.finish().text, /跑赢|跑输|0.62%/);
	quotes[concept][2] = date;
	tables.constituent = table("code name", [[haili, "海立股份"]]);
	const absent = turn(questions[2], prior);
	await absent.prepare();
	assert.match(absent.session.finish().text, /尚不能确认/);
	assert.doesNotMatch(absent.session.finish().text, /0.62%|1.36%|跑赢|跑输|不属于/);
});

test("比较不能把投资问题或非主营追问简化成公司简介", () => {
	assert.ok(!businessComparison(questions[5], questions[3]));
	for (const q of ["和特变电工相比，谁更值得买？", "两家主营业务和盈利能力比较", "比较主营和收入增速"])
		assert.ok(!businessComparison(q, questions[4]));
});

test("错误计划、超时和错误正文均不能串股，补正后只保存新股，回看不借用老股依据", async t => {
	const { turn, read, calls } = await fixture(t);
	for (const q of [questions[3], "换成海立股份", "600619现在能买吗", "600619.SH 能买吗", "换个股票，帮忙分析一下海立股份"]) {
		const { session, call } = turn(q, previous);
		await call("plan", proposal([tbea]), true);
		session.finishPartial();
		const result = session.finish();
		assert.ok(!result.codes.includes(tbea));
		assert.doesNotMatch(result.text, /特变电工|sh600089|18.27/);
	}
	const { session, call } = turn(questions[3], previous);
	await call("market_search", { keyword: "海立股份" });
	await call("market_search", { keyword: "特变电工" });
	await call("plan", proposal([tbea]), true);
	await call("plan", { ...proposal([haili]), benchmarks: [tbea] }, true);
	const data = await call("plan", proposal([haili]));
	await call("market_quotes", { codes: [tbea] }, true);
	await call("submit", conclusion("特变电工现价{{1}}。", price(data, haili)), true);
	session.finishPartial();
	const result = session.finish();
	assert.ok(result.partial);
	assert.deepEqual(result.codes, [haili]);
	assert.match(result.text, /海立股份/);
	assert.doesNotMatch(result.text, /特变电工|18.27|WeStock/i);
	assert.ok(!calls.some(item => item.includes(tbea)));
	result.commit();
	assert.equal(read(haili).decision, undefined);
	const history = turn("查看上次依据", { user: questions[3], answer: result.text, codes: result.codes }).session.finish();
	assert.deepEqual(history.codes, [haili]);
	assert.doesNotMatch(history.text, /特变电工/);
	await turn("再说说特变电工", { user: questions[4], answer: result.text, codes: result.codes }).call("plan", proposal([haili]), true);
});

test("名称冲突、同市场歧义、搜索缺失不能回用旧股票", async t => {
	const { turn, searches } = await fixture(t);
	for (const q of ["海立股份 sh600089 现在能买吗", "sh600089 海立股份如何", "未知股份如何？", "海立股份如何？"]) {
		if (q === "海立股份如何？") searches.海立股份.push(["sz000619", "海立股份"]);
		const { session, prepare } = turn(q, previous);
		await prepare();
		assert.ok(session.answered);
		assert.match(session.finish().text, /代码|市场|600619\.SH.*000619\.SZ/);
		assert.deepEqual(session.finish().codes, []);
	}
	searches.海立股份.pop();
	const { call } = turn("A股海立股份如何？", previous);
	await call("plan", proposal([haili]));
});

test("美格智能 IM 换序、句尾点名、当前股价和跌因组合均优先核对新股", async t => {
	const { turn, calls } = await fixture(t);
	for (const q of ["美格智能当前股价？今日下跌原因", "美格智能今日下跌原因", "美格智能最新价，今天为何下跌？",
		"为什么美格智能今天下跌？", "为什么今天美格智能跌了？", "今天为什么跌的是美格智能？",
		"今天股价为什么跌？我问的是美格智能", "看下美格智能的最新股价，怎么跌了",
		"美格智能当前的股价如何？今日下跌原因", "美格智能价格多少？为什么下跌", "美格智能跌的原因是什么",
		"美格智能现价是多少？今天怎么跌这么多", "今天为什么下跌，美格智能"]) {
		const intent = subjectIntent({ text: q, scope, prior: previous });
		assert.deepEqual(intent.names, ["美格智能"], q);
		assert.deepEqual(intent.inherited, [], q);
		const s = turn(q, previous);
		await s.prepare();
		assert.deepEqual(s.session.subject?.codes, [meige], q);
		assert.equal(s.session.prior, undefined);
	}
	assert.ok(!calls.some(call => call.includes(tbea)));
	for (const text of ["今天它怎么跌了？", "为什么今天会上涨", "最近为何跑输", "最近为什么一直跌？", "今日下跌原因"])
		assert.deepEqual(subjectIntent({ text, scope, prior: previous }).inherited, [tbea], text);
});

test("美格智能 IM 系统追问解释上次核名状态，失败、查无匹配和同名区分处理", async t => {
	const { turn, calls, failedSearches } = await fixture(t);
	const user = "美格智能当前股价？今日下跌原因";
	failedSearches.add("美格智能");
	const search = turn(user, previous);
	await search.prepare();
	const failure = search.session.finish();
	assert.match(failure.text, /查询失败|查询服务|暂时无法查询/);
	assert.doesNotMatch(failure.text, /唯一核对|特变电工/);
	const empty = turn("未知股份现在能买吗？", previous);
	await empty.prepare();
	assert.match(empty.session.finish().text, /未找到|没有找到|没有匹配/);
	const q = "为什么未能唯一核对股票名称和交易市场";
	for (const prior of [
		{ user, answer: failure.text, codes: [], pendingSubject: failure.pendingSubject },
		{ user, answer: "默认按 A 股 美格智能（002881.SZ） 回答。同名标的还有 港股 美格智能（03268.HK）。", codes: [meige], subjectName: "美格智能" },
	]) {
		calls.length = 0;
		const s = turn(q, prior);
		await s.prepare();
		assert.ok(s.session.answered);
		assert.deepEqual(calls, []);
		const reply = s.session.finish();
		assert.deepEqual(reply.codes, prior.codes);
		if (prior.codes.length) assert.match(reply.text, /A 股.*港股/);
		else assert.match(reply.text, /查询失败|查询服务|暂时无法查询/);
	}
});

test("美格智能 IM 旧版核对失败经解释后还能继续指定市场，解释不会自行认定失败原因", async t => {
	const { turn, calls } = await fixture(t);
	const user = "美格智能当前股价？今日下跌原因";
	const prior = { user, answer: "本轮未能唯一核对股票名称和交易市场，请提供带市场的证券代码好吗？", codes: [] };
	for (const text of ["为什么未能唯一核对股票名称和交易市场", "为什么没法唯一确认交易市场？", "为何无法确认证券代码？"]) {
		calls.length = 0;
		const explain = turn(text, prior);
		await explain.prepare();
		const answer = explain.session.finish();
		assert.equal(answer.pendingSubject, user);
		assert.match(answer.text, /没有记录.*美格智能/);
		assert.deepEqual(calls, []);
		const context = { user: text, answer: answer.text, codes: answer.codes, pendingSubject: answer.pendingSubject };
		const hk = turn("这家公司主要做什么？港股呢？", context);
		await hk.prepare();
		assert.deepEqual(hk.session.finish().codes, [meigeHK]);
		const a = turn("A 股", context);
		await a.prepare();
		assert.deepEqual(a.session.finish().codes, [meige]);
		assert.match(a.session.question, /美格智能当前股价.*下跌原因/);
	}
});

test("公司主营和港股合句只展示一次主营，分两条追问也能承接", async t => {
	const { turn, tables } = await fixture(t);
	const prior = { user: "美格智能现在能买吗？", codes: [meige], subjectName: "美格智能", answer: "美格智能" };
	tables.profile = table("code name industry business introduction", [
		[meige, "美格智能", "通信", "美格智能技术股份有限公司是一家主要提供无线通信模组及解决方案的中国公司。该公司的模组及解决方案广泛应用于智能网联车及无线宽带领域。", "-"],
		[meigeHK, "美格智能", "资讯科技业", "一般经营项目:电子产品的技术服务；许可经营项目:移动终端生产。",
			"公司成立于早年。" + "产品与服务。".repeat(40) + "公司的主营业务是以智能模组为核心的通信模组和物联网行业解决方案。企业荣誉若干。"],
	]);
	const a = turn("这家公司主要做什么？", prior);
	await a.prepare();
	const reply = a.session.finish();
	assert.match(reply.text, /无线通信模组/);
	assert.doesNotMatch(reply.text, /主营业务是.*有限公司是/);
	for (const text of ["这家公司主要做什么？港股呢？", "这家公司是做什么的？港股呢？", "这家公司主要做什么，港股呢", "港股呢？"]) {
		const s = turn(text, { ...prior, user: "这家公司主要做什么？", answer: reply.text });
		await s.prepare();
		const result = s.session.finish();
		assert.ok(result.answered && !result.partial, result.text);
		assert.deepEqual(result.codes, [meigeHK]);
		assert.match(result.text, /美格智能.*03268\.HK/);
		assert.equal(result.text.match(/智能模组/g)?.length, 1);
		assert.doesNotMatch(result.text, /listedDate|一般经营项目|许可经营|企业荣誉|\\n.*业务.*业务/);
	}
});

test("美格智能同名默认唯一 A 股，概念与主营追问沿用已核定市场，显式港股或代码覆盖默认", async t => {
	const { turn, calls } = await fixture(t);
	const buy = turn("美格智能现在能买吗？", previous);
	const data = await buy.call("plan", proposal([meige]));
	await buy.call("submit", conclusion("先观察，报价{{1}}。", price(data, meige)));
	const result = buy.session.finish();
	assert.deepEqual(result.codes, [meige]);
	assert.match(result.text, /默认按 A 股 美格智能（002881\.SZ）.*港股 美格智能（03268\.HK）/);
	assert.ok(!calls.some(call => call.startsWith("tunmeng_market_quotes") && call.includes(meigeHK)));
	const prior = { user: "美格智能现在能买吗？", answer: result.text, codes: result.codes, subjectName: result.subjectName };
	const business = turn(questions[1], prior);
	await business.prepare();
	assert.deepEqual(business.session.finish().codes, [meige]);
	assert.match(business.session.finish().text, /无线通信模组/);
	assert.doesNotMatch(business.session.finish().text, /特变电工|组合待核/);
	const switchAfterBusiness = turn("港股呢", { ...prior, user: "这家公司主要做什么？", answer: business.session.finish().text });
	await switchAfterBusiness.prepare();
	assert.deepEqual(switchAfterBusiness.session.subject?.codes, [meigeHK]);
	assert.equal(switchAfterBusiness.session.question, "港股美格智能主要做什么？");
	const theme = turn("它算特物理ai概念股吗？", { ...prior, user: questions[1], answer: business.session.finish().text });
	await theme.prepare();
	assert.deepEqual(theme.session.finish().codes, [meige]);
	assert.match(theme.session.finish().text, /尚不能确认/);
	assert.doesNotMatch(theme.session.finish().text, /不属于|是的/);
	for (const q of ["港股美格智能现在能买吗？", "美格智能 03268.HK 现在能买吗？", "港股呢？"]) {
		const hk = turn(q, prior);
		await hk.call("plan", proposal([meige]), true);
		await hk.call("plan", proposal([meigeHK]));
		assert.deepEqual(hk.session.subject?.codes, [meigeHK]);
	}
});

test("美格智能市场待确认时不会把代词交给模型，明确选市场后继续原咨询", async t => {
	const { turn, searches, calls } = await fixture(t);
	searches.美格智能 = [[meigeHK, "美格智能"], ["usMEIG", "美格智能"]];
	const initial = turn("美格智能现在要抛了吗");
	await initial.prepare();
	const first = initial.session.finish();
	assert.deepEqual(first.codes, []);
	assert.match(first.text, /港股.*03268\.HK.*美股.*MEIG/);
	const prior = { user: "美格智能现在要抛了吗", answer: first.text, codes: first.codes, pendingSubject: first.pendingSubject };
	calls.length = 0;
	const followup = turn(questions[1], prior);
	await followup.prepare();
	assert.ok(followup.session.answered);
	const unresolved = followup.session.finish();
	assert.deepEqual(unresolved.codes, []);
	assert.equal(unresolved.pendingSubject, prior.user);
	assert.deepEqual(calls, []);
	const chosen = turn("港股", { ...prior, user: questions[1], pendingSubject: unresolved.pendingSubject });
	await chosen.call("plan", proposal([meigeHK]));
	assert.equal(chosen.session.question, "港股美格智能现在要抛了吗");
	const legacy = turn(questions[1], { ...prior, pendingSubject: undefined, answer: "本轮未能唯一核对股票名称和交易市场，请提供带市场的证券代码好吗？" });
	await legacy.prepare();
	assert.ok(legacy.session.answered);
	assert.deepEqual(legacy.session.finish().codes, []);
});

test("海立的行业入场线被拦截后，保留已核实理由并直接补上财务观察条件", async t => {
	const { turn, searches, tables } = await fixture(t);
	const sector = "pt01801110";
	searches.家用电器 = [[sector, "家用电器", "申万一级行业清单"]];
	tables.valuation = table("code name EndDate PeTTM", [[sector, "家用电器", date, "17.62"]]);
	const { session, call } = turn(questions[3], previous);
	const data = await call("plan", { ...proposal([haili]), scenes: ["valuation"] });
	const stock = price(data, haili);
	const pe = { ...price(data.split("### tunmeng_sector_chain")[1], sector), field: "PeTTM" };
	assert.equal(session.repairLimitMs, 8_000);
	await call("submit", { structured: { analysis: [
		{ section: "结论", text: "当前先观察。", evidence: [stock] },
		{ section: "理由", text: "现价{{1}}，还需要观察利润能否持续改善。", evidence: [stock] },
		{ section: "下一步", text: "等估值回落到接近行业{{1}}再考虑买入。", evidence: [pe] },
	] } });
	const result = session.finish();
	assert.ok(result.answered && !result.partial, result.text);
	assert.match(result.text, /接下来看什么[\s\S]*毛利率[\s\S]*14\.68%/);
	assert.doesNotMatch(result.text, /行业.*再考虑买入|17\.62 倍/);
});

test("特变电工理由缺区间被拦截，补修超时后保留证据和下一步", async t => {
	const { turn } = await fixture(t);
	const { session, call } = turn(questions[0]);
	const data = await call("plan", proposal([tbea]));
	const stock = price(data, tbea);
	await call("submit", { structured: { analysis: [
		{ section: "结论", text: "先等利润进一步确认。", evidence: [stock] },
		{ section: "理由", text: "报价快照{{1}}，已略高于无扩张基准情景的合理价值区间上沿。", evidence: [stock] },
	] } }, true);
	session.beginRepair();
	session.finishPartial();
	const result = session.finish();
	assert.ok(result.partial);
	assert.match(result.text, /特变电工[\s\S]*接下来看什么[\s\S]*19\.12%/);
	assert.doesNotMatch(result.text, /高于无扩张/);
});

test("概念未命中、成分表不全和跨日行情不能给出否定或虚假强弱", async t => {
	const { turn, tables, quotes } = await fixture(t);
	tables.constituent = table("code name", [[haili, "海立股份"]]);
	const member = turn(questions[2], previous);
	await member.prepare();
	assert.ok(member.session.finish().partial);
	assert.match(member.session.finish().text, /无法确认|尚不能确认/);
	assert.doesNotMatch(member.session.finish().text, /不属于|不是特高压/);
	quotes[industry][2] = "2026-12-16";
	const heat = turn(questions[1], previous);
	await heat.prepare();
	assert.ok(heat.session.finish().partial);
	assert.doesNotMatch(heat.session.finish().text, /跑赢|跑输|1.2%/);
	const evidence = indexedEvidence({ tool: "tunmeng_fundamentals", codes: [tbea],
		text: table("code NPParentCompanyCutYOY_Q", [[tbea, "9.44"]]) }, "E1").rows[0];
	const fact = lookup({ row: evidence.id, field: "NPParentCompanyCutYOY_Q" }, new Map([[evidence.id, evidence]]),
		{ ...proposal([tbea]), time: "current", kind: "direct", scenes: [] }, date);
	assert.ok(typeof fact !== "string" && fact.metric === "单季扣非归母净利润同比增幅 9.44%");
});

test("旧错股会话与多股对比后不猜测代词，显式换股仍可继续", async t => {
	const { turn } = await fixture(t);
	const old = { codes: [tbea], user: questions[3], answer: "特变电工 sh600089 · 报价快照 18.23 元" };
	for (const prior of [old, { ...old, codes: [tbea, haili] }]) {
		for (const q of ["查看上次依据", questions[4]]) {
			const s = turn(q, prior);
			await s.prepare();
			assert.deepEqual(s.session.finish().codes, []);
			assert.match(s.session.finish().text, /不一致|哪一只/);
		}
		const ok = turn("海立股份的主营是什么？", prior);
		await ok.prepare();
		assert.deepEqual(ok.session.finish().codes, [haili]);
		assert.match(ok.session.finish().text, /海立股份.*压缩机/);
	}
});

test("两股比较不得用单方报价交付相对结论，错名报价不可降级", async t => {
	const { turn, quotes } = await fixture(t);
	const pair = turn(questions[5], { codes: [haili], user: questions[4], answer: "海立股份" });
	const data = await pair.call("plan", { ...proposal([haili]), benchmarks: [tbea] });
	await pair.call("submit", conclusion("前者更合适，现价{{1}}。", price(data, haili)), true);
	pair.session.finishPartial();
	assert.doesNotMatch(pair.session.finish().text, /前者更合适/);
	assert.match(pair.session.finish().text, /未完成双方/);
	quotes[haili][1] = "特变电工";
	const failed = turn(questions[3], previous);
	await failed.call("plan", proposal([haili]));
	failed.session.finishPartial();
	assert.doesNotMatch(failed.session.finish().text, /特变电工|11.20/);
});

test("公司名称、切回与承接问题分开识别，买卖混合问题不能被行业快答截断", async t => {
	for (const [q, name] of [["再看一下海立股份", "海立股份"], ["特变电工是特高压概念股吗", "特变电工"],
		["今天比亚迪怎么样", "比亚迪"], ["美的集团的主营是什么", "美的集团"], ["切回特变电工", "特变电工"]]) {
		assert.deepEqual(subjectIntent({ text: q, prior: previous, scope }).names, [name]);
	}
	const { turn, calls } = await fixture(t);
	const { session, prepare, call } = turn("海立股份主要做什么？现在能买吗？", previous);
	await prepare();
	assert.ok(!session.answered);
	const data = await call("plan", proposal([haili]));
	assert.match(await call("sector_profile"), /压缩机/);
	assert.equal(calls.filter(name => name.startsWith("profile ")).length, 1);
	await call("submit", conclusion("先观察，现价{{1}}。", price(data, haili)));
	assert.match(session.finish().text, /先观察[\s\S]*压缩机/);
	assert.doesNotMatch(session.finish().text, /特变电工/);
});

test("只有所属行业估值能作为对照，未选股票的行业与持仓笔记不能混入", async t => {
	const { turn, tables, searches, calls } = await fixture(t);
	const sector = "pt01801110";
	searches.家用电器 = [[sector, "家用电器", "申万一级行业清单"]];
	tables.valuation = table("code name EndDate PeTTM", [[sector, "家用电器", date, "17.25"]]);
	const { call, session } = turn(questions[3], previous);
	const data = await call("plan", { ...proposal([haili]), scenes: ["valuation"] });
	assert.ok(calls.includes("valuation " + sector));
	assert.ok(!calls.includes("tunmeng_market_search 电力设备"));
	await call("consultation_notes", { action: "read", symbol: tbea }, true);
	const pe = { ...price(data.split("### tunmeng_sector_chain")[1], sector), field: "PeTTM" };
	await call("submit", conclusion("暂时观察，报价{{1}}，行业滚动市盈率{{2}}。", price(data, haili), pe));
	const response = session.finish();
	assert.deepEqual(response.codes, [haili]);
	assert.match(response.text, /17.25 倍/);
	assert.doesNotMatch(response.text, /特变电工|电力设备/);
});
