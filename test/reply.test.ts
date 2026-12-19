import assert from "node:assert/strict";
import { mkdtemp, rm, cp, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Value } from "typebox/value";
import { createShiExtension, type ConsultRequest } from "../src/agent/extension.ts";
import type { Plan } from "../src/agent/routes.ts";
import { indexedEvidence, verifyReply, mergeVerified, structuredReplySchema } from "../src/agent/structured-reply.ts";
import { renderVerified } from "../src/agent/reply/render.ts";
import { selectProfile } from "../src/agent/reply/policy.ts";
import { loadReplyTemplates } from "../src/agent/reply/templates.ts";
import { deye, hans, mockMarket, published } from "./fixtures/reply-cases.ts";

const templates = loadReplyTemplates();
const request = { scope: "reply-test", text: "现在能买吗？" };
const decision: Plan = { kind: "decision", time: "current", scenes: ["timing", "valuation"], codes: [deye.code] };
const ref = (row: string, field: string) => ({ row, field });
const quote = ref("E1.1", "price"), range = ref("B1.1", "合理价值区间");

test("直通、速览、深度和同股追问分开选择，切股与主动查行情不继承追问", () => {
	const prior = { user: request.text, answer: "先等交付情况。", codes: [deye.code] };
	const mode = (text: string, plan = decision, deep = false) => selectProfile(templates, { ...request, text, deep, prior }, plan).mode;
	assert.equal(mode("现在能买吗？"), "brief");
	assert.equal(mode("如果我已经持有呢？"), "followup");
	assert.equal(mode("你为什么这么担心火灾？"), "followup");
	assert.equal(mode("跌到多少可以重新考虑？"), "followup");
	assert.equal(mode("这是什么意思？", { ...decision, kind: "direct" }), "direct");
	assert.equal(mode("那最新报价呢？", { ...decision, kind: "direct" }), "direct");
	assert.equal(mode("那另一家呢？", { ...decision, codes: [hans.code] }), "brief");
	assert.equal(mode("如果我已经持有呢？", decision, true), "deep");
	assert.equal(mode("请详细分析"), "deep");
	assert.equal(mode("不要详细分析，只说结论"), "brief");
	assert.equal(selectProfile(templates, { ...request, text: "列出全部依据" }, decision).evidenceDisplay, "full");
});

test("每轮重读模板并检查配置，补修沿用该轮的内容", async () => {
	const dir = await mkdtemp(join(tmpdir(), "shi-replies-"));
	try {
		await cp(new URL("../prompts/reply/", import.meta.url), dir, { recursive: true });
		const first = loadReplyTemplates(dir);
		const config = JSON.parse(await readFile(join(dir, "profiles.json"), "utf8"));
		config.profiles.brief.targetChars = 199;
		await writeFile(join(dir, "profiles.json"), JSON.stringify(config));
		await writeFile(join(dir, "brief.md"), "新模板");
		const second = loadReplyTemplates(dir);
		assert.match(first.guide(selectProfile(first, request, decision)), /A · 操盘速览/);
		assert.match(second.guide(selectProfile(second, request, decision)), /新模板[\s\S]*199/);
		config.profiles.brief.template = "../style.md";
		await writeFile(join(dir, "profiles.json"), JSON.stringify(config));
		assert.throws(() => loadReplyTemplates(dir), /回复配置/);
	} finally { await rm(dir, { recursive: true, force: true }); }
});

async function frozenRows() {
	const report = (await published.readPublished(deye.code, deye.day))!;
	const { shareableSummary, ...publication } = report;
	const base = indexedEvidence({ tool: "tunmeng_research_read", codes: decision.codes, text: shareableSummary, publication }, "B1");
	const prices = indexedEvidence({ tool: "tunmeng_market_quotes", codes: decision.codes, text: deye.quote }, "E1");
	return new Map([...base.rows, ...prices.rows].map(r => [r.id, r]));
}

test("引用只绑定同段本轮证据，拒绝跨股、跨币种、无报价比较和未复算结果", async () => {
	const rows = await frozenRows();
	const check = (text: string, evidence = [quote, range]) => verifyReply({ facts: [quote], analysis: [{ section: "理由", text, evidence }] },
		rows, { ...decision, benchmarks: [deye.peer] }, deye.day);
	for (const text of ["报价 {{0}}。", "报价 {{3}}。", "{{计算1}}", "{{1.foo}}", "{{日期9}}", "{{1}} + 23", "{{1}} ６５元"]) {
		assert.equal(check(text).analysis.length, 0, text);
	}
	assert.equal(check("现价已低于区间。", [range]).issues[0].code, "comparison_basis");
	assert.equal(check("现价 {{1}} 低于 {{2}}。").analysis.length, 1);
	rows.get("B1.1")!.currency = "USD";
	assert.equal(check("报价 {{1}} 低于 {{2}}。").issues[0].code, "currency_mismatch");
	rows.get("E1.2")!.cells.price = "23";
	assert.equal(check("同业报价 {{1}} 低于 {{2}}。", [ref("E1.2", "price"), range]).issues[0].code, "scope_mismatch");
});

test("超过十二条证据、补修同栏或者限制可见资料时也保留已核实的判断和风险", async () => {
	const rows = await frozenRows();
	const refs = Array.from({ length: 14 }, (_, i) => {
		const id = "E5." + (i + 1);
		const source = rows.get("E1.1")!;
		rows.set(id, { ...source, id, cells: { ...source.cells, price: String(i + 1) } });
		return ref(id, "price");
	});
	const first = verifyReply({ facts: refs.slice(0, 10), analysis: [
		{ section: "结论", text: "等待交付确认。", evidence: refs.slice(10) },
		{ section: "理由", text: "交货仍有变数。", evidence: [range] },
		{ section: "风险", text: "停产可能影响订单。", evidence: [quote] },
		{ section: "理由", text: "不支持 {{2}}。", evidence: [quote] },
	] }, rows, decision, deye.day);
	const fixed = verifyReply({ analysis: [{ section: "理由", text: "报价快照 {{1}}。", evidence: [quote] }] }, rows, decision, deye.day);
	const reply = mergeVerified(first, fixed);
	const brief = renderVerified(reply, decision, false, { profile: { ...selectProfile(templates, request, decision), maxVisibleFacts: 0 } });
	assert.match(brief, /等待交付确认[\s\S]*交货仍有变数[\s\S]*64.65 元[\s\S]*停产可能影响订单/);
	const full = renderVerified(reply, decision, false, { profile: selectProfile(templates, { ...request, text: "列出证据" }, decision) });
	assert.match(full, /依据 12、13、14、15/);
	assert.match(full, /15\. 德业股份 sh605117 · 报价快照 14 CNY/);
	assert.doesNotMatch(full, /undefined|不支持/);
});

type Tool = { name: string; execute(id: string, params: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
async function replay(sample: typeof deye, options: Partial<ConsultRequest> = {}) {
	const turn = createShiExtension({ ...request, text: sample.code + " " + sample.peer + " 现在能买吗？",
		time: Date.parse(sample.day + "T08:00:00Z"), ...options }, published, null);
	const tools = new Map<string, Tool>();
	turn.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
	async function execute(name: string, params: object) {
		const out = await tools.get("tunmeng_" + name)!.execute("id", params);
		assert.ok(!out.isError, out.content[0].text);
		return out.content[0].text;
	}
	const planned = await execute("plan", { ...decision, codes: [sample.code], benchmarks: [sample.peer], scenes: ["timing", "valuation", "drawdown"] });
	const find = (match: string, field: string) => {
		const row = planned.split("\n").find(line => line.startsWith("| E") && line.includes(match))?.split("|")[1].trim();
		assert.ok(row, match);
		return ref(row, field);
	};
	return { planned, find, execute, submit: async (structured: unknown) => {
		assert.ok(Value.Check(structuredReplySchema, structured));
		await execute("submit", { structured });
		const reply = turn.finish();
		assert.ok(reply.answered);
		assert.ok(!reply.partial);
		assert.doesNotMatch(reply.text, /部分内容未通过|\{\{|E\d+\.\d+|MainNetFlow|MA_60|S2 S2/);
		assert.equal(reply.text.match(/不构成收益承诺/g)?.length, 1);
		if (process.argv.includes("--preview") && !options.deep && !options.prior && reply.text.startsWith("### "))
			console.log(reply.text + "\n");
		return reply;
	} };
}

test("德业股份 · 新风险与旧估值并列，普通缺口不触发 partial，交付后可提交笔记", async t => {
	t.after(mockMarket(deye));
	const dir = await mkdtemp(join(tmpdir(), "shi-note-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const params = { noteDirectory: dir };
	const { planned, find, submit, execute } = await replay(deye, params);
	assert.match(planned, /A · 操盘速览/);
	await execute("consultation_notes", { action: "update", symbol: deye.code, facts: [{ key: "问题", quote: "现在能买吗？" }] });
	const price = find("64.65", "price"), news = find("火灾", "title");
	const reply = await submit({
		stance: "偏中性",
		analysis: [
			{ section: "结论", text: "价格有吸引力，先等公司说明交付情况", evidence: [price, range, news] },
			{ section: "理由", text: "报价快照 {{1}} 低于基准增长情景的合理价值区间 {{2}}。这份估值的资料截至 {{日期2}}，之后才有火灾报道。", evidence: [price, range, news] },
			{ section: "理由", text: "德业 {{指标1}}，同期光伏设备板块为 {{2}}。个股跌得更深，还不能确认跌势结束。", evidence: [find("64.65", "chg_10d"), find("-4.08", "chg_10d")] },
			{ section: "下一步", text: "如果公司确认交付计划未变、毛利率能稳住，可以再考虑买入。如果停产导致订单延期，就要重估盈利。", evidence: [news, ref("B1.1", "成立条件")] },
			{ section: "代价", text: "等公司披露可能错过第一波反弹。", evidence: [news] },
		],
		gaps: ["还缺公司对停产范围和交付影响的说明。", "机构目标价口径覆盖机构仅两家，参考意义有限。", "机构目标价口径覆盖机构数量少，参考意义有限。"],
	});
	assert.match(reply.text, /^### 德业股份｜🟡 价格有吸引力/);
	assert.match(reply.text, /64\.65 元[\s\S]*69\.73–92\.64 元\/股[\s\S]*火灾/);
	assert.match(reply.text, /近 10 日涨跌幅 -14\.81%[\s\S]*-4\.08%/);
	assert.doesNotMatch(reply.text, /WeStock|已发布内部基线|资讯 2026-12-14 15:31:46/i);
	assert.match(reply.text, /资料截至 .*2026-12-08/);
	assert.match(reply.text, /还缺公司/);
	assert.doesNotMatch(reply.text, /机构目标价|已核实资料|依据 \d|分析判断/);
	reply.commit();
	// Simulate an existing decision saved before the display change.
	const saved = join(dir, (await readdir(dir)).find(file => file.endsWith(".json"))!);
	const record = await readFile(saved, "utf8");
	assert.match(record, /已核实资料/);
	assert.doesNotMatch(record, /WeStock/i);
	const legacy = record.replace("**已核实资料**", "**已核实资料 · WeStock**");
	await writeFile(saved, legacy);
	const history = createShiExtension({ scope: request.scope, text: "查看上次依据", noteDirectory: dir,
		time: Date.parse("2026-12-16T06:00Z"), prior: { user: request.text, answer: reply.text, codes: reply.codes } }).finish();
	assert.match(history.text, /v1\.0 · 发布于 2026-12-14 · 证据截至 2026-12-08/);
	assert.match(history.text, /资讯，2026-12-14 15:31:46/);
	assert.doesNotMatch(history.text, /WeStock/i);
	assert.equal(await readFile(saved, "utf8"), legacy);
	const follow = await replay(deye, { ...params, text: "为什么这么在意火灾？" + deye.peer,
		prior: { user: request.text, answer: reply.text, codes: [deye.code] } });
	assert.match(follow.planned, /C1 · 继续追问/);
	assert.match(await follow.execute("consultation_notes", { action: "read", symbol: deye.code }), /现在能买吗/);
	const answer = await follow.submit({ analysis: [{ section: "结论", text: "交货延期可能让收入推迟确认。", evidence: [follow.find("火灾", "title")] }] });
	assert.match(answer.text, /^交货延期/);
	assert.doesNotMatch(answer.text, /###|🟡|为什么这样判断|69\.73/);
});

test("大族激光 · 无内部基线，快照、均线、资金方向和机构预期口径分明，深度模式单独组织", async t => {
	t.after(mockMarket(hans));
	for (const deep of [false, true]) {
		const { planned, find, submit } = await replay(hans, { deep });
		assert.match(planned, deep ? /B · 深度分析/ : /A · 操盘速览/);
		assert.doesNotMatch(planned, /B1\.1/);
		const price = find("51.65", "price"), ma = find("61.174", "MA_60"), flow = find("-321081088", "MainNetFlow10D");
		const answer = await submit({
			stance: "偏谨慎", facts: [find("52.48", "chipAvgCost"), find("152.1916", "NPParentCompanyYOY")],
			analysis: [
				{ section: "结论", text: "如果是想抄底，我会先等", evidence: [price, ma, flow] },
				{ section: "理由", text: "报价快照 {{1}}，仍低于 {{指标2}}。{{指标3}}，资金面还没给出反转信号。", evidence: [price, ma, flow] },
				{ section: "走势", text: "大族激光 {{指标1}}，同期深证成指为 {{2}}。个股明显更弱。", evidence: [find("51.65", "chg_60d"), find("-18.39", "chg_60d")] },
				{ section: "估值", text: "当前市盈率 {{1}}，机构预测为 {{2}}。预测样本还没核实，不能靠它判断便宜。", evidence: [find("51.65", "pe_ratio"), find("11.79", "pe")] },
				{ section: "下一步", text: "短线等股价企稳、资金流出收窄。长期则要先核实盈利增长能否持续。", evidence: [ma, flow] },
				{ section: "代价", text: "现在买要承担继续下跌的风险，等股价站稳则可能买得更贵。", evidence: [price, ma] },
			],
		});
		assert.match(answer.text, /^### 大族激光｜🔴 如果是想抄底/);
		assert.match(answer.text, /51\.65 元[\s\S]*60 日均线 61\.17 元[\s\S]*近 10 日主力资金净流出 3\.21 亿元/);
		assert.match(answer.text, /-44\.82%[\s\S]*-18\.39%/);
		assert.match(answer.text, /21\.24 倍[\s\S]*11\.79 倍[\s\S]*预测样本/);
		assert.doesNotMatch(answer.text, /已发布内部基线|依据 \d|已核实资料/);
		if (deep) assert.match(answer.text, /投资逻辑[\s\S]*现价贵不贵[\s\S]*当前交易位置[\s\S]*关键数据[\s\S]*筹码平均成本[\s\S]*归母净利润同比增幅/);
		else assert.doesNotMatch(answer.text, /关键数据|筹码平均成本|归母净利润同比增幅/);
	}
});

test("复算结果仅在有对应输入时嵌入正文", async t => {
	t.after(mockMarket(hans));
	const { execute, find, submit } = await replay(hans);
	const calculated = await execute("calculate", { expression: "(51.65-52.48)/52.48", metric: "涨跌幅", percent: true });
	assert.match(calculated, /计算1/);
	const result = await submit({ analysis: [{ section: "理由", text: "报价 {{1}} 相对筹码平均成本 {{2}} 的价差为 {{计算1}}。",
		evidence: [find("51.65", "price"), find("52.48", "chipAvgCost")] }] });
	assert.match(result.text, /-1\.5816%/);
});

test("直通查价保留快照日期，省略数据平台和来源尾注", async () => {
	const rows = await frozenRows();
	const direct: Plan = { ...decision, kind: "direct", scenes: [] };
	const answer = verifyReply({ facts: [quote, ref("E1.1", "pe_ratio")] }, rows, direct, deye.day);
	const text = renderVerified(answer, direct, false);
	assert.match(text, /德业股份 sh605117 · 2026-12-15 · 报价快照 64.65 元，市盈率 16.15 倍/);
	assert.doesNotMatch(text, /WeStock|行情、报价快照/i);
	assert.doesNotMatch(text, /建议|结论|不构成|已核实资料|依据/);
});

test("实测模型首轮与补修的表达变体仍按准确字段取值，不接受伪造名称和错配周期", async () => {
	const rows = await frozenRows();
	for (const [tool, text, id] of [["tunmeng_market_history", deye.technical, "E2"], ["tunmeng_capital", deye.flow, "E3"],
		["tunmeng_news", deye.news, "E4"]]) {
		for (const row of indexedEvidence({ tool, codes: decision.codes, text }, id).rows) rows.set(row.id, row);
	}
	const ma = ref("E2.1", "MA_20"), flow = ref("E3.1", "MainNetFlow10D");
	const check = (text: string, evidence = [quote, ma, flow]) => verifyReply({ facts: [quote],
		analysis: [{ section: "理由", text, evidence }] }, rows, decision, deye.day);
	const first = check("现价{{1}}元仍低于20日均线{{2}}，近10日主力净流出{{3}}。");
	assert.equal(first.analysis[0].text, "现价**64.65 元**仍低于20日均线**73.52 元**，近10日主力净流出**2.76 亿元**。");
	assert.match(check("报价 {{price1}} 低于{{indicator2}}，{{MainNetFlow10D3}}。").analysis[0].text,
		/64\.65 元.*20 日均线 73\.52 元.*近 10 日主力资金净流出 2\.76 亿元/);
	assert.equal(check("等股价收复 {{2}}。近10日主力资金 {{3}}。").analysis[0].text,
		"等股价收复 **20 日均线 73.52 元**。近10日主力资金 **净流出 2.76 亿元**。");
	assert.match(check("{{date1}} 有媒体报道。", [ref("E4.1", "time")]).analysis[0].text, /^2026-12-14 15:31:46/);
	for (const invalid of ["股价低于60日均线{{2}}。", "现价为{{MA_201}}。", "截至10日为{{1}}。", "报价{{price2}}。"]) {
		assert.equal(check(invalid).analysis.length, 0);
	}
	assert.equal(check("本轮下跌主因是事故。", [ref("E1.1", "chg_10d")]).issues[0].code, "unsupported_cause");
	const second = check("当前 {{1}}，{{指标3}}，先等企稳。");
	assert.equal(mergeVerified(first, second).analysis.length, 1);
	const rejected = verifyReply({ analysis: [
		{ section: "理由", text: "当前价 {{9}}。", evidence: [quote] },
		{ section: "理由", text: "另一边，交付计划尚待确认。", evidence: [range] },
	] }, rows, decision, deye.day);
	assert.deepEqual(mergeVerified(rejected, second).analysis.map(part => part.text), [second.analysis[0].text, "另一边，交付计划尚待确认。"]);
	const noInputs = verifyReply({ facts: [quote], analysis: [{ section: "理由", text: "价差 {{计算1}}。", evidence: [quote] }] },
		rows, decision, deye.day, { items: [{ equation: "51.65-52.48", value: "-0.83" }], user: "" });
	assert.equal(noInputs.issues[0].code, "inline_reference");
});

test("深度答复合并同义缺口，关键风险不受旁注数量影响", async () => {
	const data = verifyReply({
		analysis: [{ section: "风险", text: "交付延期将影响原先的盈利判断。", evidence: [range] }],
		gaps: ["机构目标价口径覆盖机构仅两家，参考意义有限。", "机构目标价口径覆盖机构数量少，参考意义有限。", "停产范围还不明确。"],
	}, await frozenRows(), decision, deye.day);
	for (const deep of [false, true]) {
		const text = renderVerified(data, decision, false, { profile: selectProfile(templates, { ...request, deep }, decision) });
		assert.match(text, /交付延期将影响/);
		assert.equal(text.match(/参考意义有限/g)?.length, 1);
		assert.equal(text.includes("停产范围还不明确"), deep);
	}
});
