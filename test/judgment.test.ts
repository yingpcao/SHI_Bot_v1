import test from "node:test";
import assert from "node:assert/strict";
import { indexedEvidence, verifyReply, renderVerified, type EvidenceRow } from "../src/agent/structured-reply.ts";
import { simpleEntry, briefEvidence } from "../src/agent/reply/brief.ts";
import type { Plan } from "../src/agent/routes.ts";

const date = "2026-12-17", h = "sh600619", t = "sh600089", sector = "pt01801110";
const plan: Plan = { time: "current", kind: "decision", codes: [h], benchmarks: [sector], scenes: ["timing", "valuation"] };
const tbea = { ...plan, codes: [t], benchmarks: [] };
const pair = { ...plan, kind: "direct" as const, codes: [h,t], benchmarks: [] };
const rows = new Map<string, EvidenceRow>();
function add(id: string, tool: string, codes: string[], view: string, ...data: string[]) {
	const text = [data[0], data[0].split("|").map(() => "---").join("|"), ...data.slice(1)].map(r => "| " + r + " |").join("\n");
	for (const row of indexedEvidence({ tool: "tunmeng_" + tool, codes, view, text }, id).rows) rows.set(row.id, row);
}
add("E1", "market_quotes", [h], "", "code|name|time|price|low|pe_ratio|pe_fwd", h + "|海立股份|2026-12-17|14.06|13.90|62.5|19.28");
add("E2", "expectations", [h], "report_list", "time|title", "2025-12-31 17:24:06|【互动易】海立特冷销售光刻机用冷却系统占比低于0.003%");
add("E3", "sector_chain", [sector], "valuation", "code|EndDate|PeTTM", sector + "|20261216|17.6273");
add("E4", "fundamentals", [t,h], "finance", "code|EndDate|GrossIncomeRatio|NPParentCompanyOwnersTTM|NPParentCompanyOwners",
	t+"|2026-09-30|19.1206|4012223416.10|3542200443.02", h+"|2026-09-30|14.675|241458241.85|224970540.05",
	h+"|2026-06-30|13.22|222222222|120000000");
add("B1", "research_read", [t], "", "code|date|类型|窗口|触发条件",
	t + "|2026-12-15|预警|2027年半年报（2027-08）|2027年半年报综合毛利率<17.5%",
	t + "|2026-12-15|证伪|2026年报（2027-04）|2026年报归母净利润<48亿元");
add("E5","market_quotes",[t],"","code|name|time|price|chg_ytd",t+"|特变电工|2026-12-17|18.13|-17.06");
add("E6","fundamentals",[h],"finance","code|EndDate|NPParentCompanyYOY_Q|ROEWeighted",h+"|2026-09-30|178.93|5");
add("E7","market_history",[h],"technical","code|date|MA_20",h+"|2026-12-17|14.86");
add("B2","research_read",[t],"","code|date|currency|情景|合理价值区间",t+"|2026-12-15|CNY|无扩张|13.63–17.89元/股");
const ref = (row:string,field:string) => ({ row, field });
const check = (p: Plan, text: string, ...evidence: ReturnType<typeof ref>[]) =>
	verifyReply({ analysis: [{section: "理由", text, evidence}] }, rows, p, date, { items: [], user: "", inlineRange: true });
const reason = (p: Plan, text: string, ...evidence: ReturnType<typeof ref>[]) => {
	const output = check(p, text, ...evidence);
	assert.equal(output.analysis.length, 0, text);
	return output.issues[0].code;
};
const body = (p: Plan, text: string, ...evidence: ReturnType<typeof ref>[]) => {
	const output = check(p, text, ...evidence);
	assert.deepEqual(output.issues, [], text);
	return renderVerified(output, p, false);
};

test("特变电工报价在无扩张区间上方时自动给出每股价差，方向写反需补修", () => {
	const price = ref("E5.1","price"), range = ref("B2.1","合理价值区间");
	assert.match(body(tbea,"现价{{1}}略高于无扩张区间{{2}}的上沿。",price,range), /比上沿高 0\.24 元/);
	assert.match(body(tbea,"现价{{1}}，已略高于无扩张区间{{2}}的上沿。",price,range), /比上沿高 0\.24 元/);
	assert.equal(reason(tbea,"现价{{1}}低于无扩张区间{{2}}。",price,range),"comparison_basis");
	assert.equal(reason(tbea,"报价快照{{1}}，已略高于无扩张基准情景的合理价值区间上沿。",price),"comparison_basis");
	assert.equal(reason(tbea,"报价快照{{1}}，已略高于无扩张基准情景的合理价值区间上沿。",price,range),"comparison_basis");
	assert.doesNotMatch(body(tbea,"现价{{1}}，无扩张区间{{2}}。",price,range), /比上沿/);
});

test("特变电工实测：三季报与未来预警分开，证伪条件不充当增长验证", () => {
	const margin = ref("E4.1","GrossIncomeRatio"), warning = ref("B1.1","触发条件"), negative = ref("B1.2","触发条件");
	assert.equal(reason(tbea, "三季报综合毛利率{{1}}，尚在预警条件{{2}}之上，主业暂时没恶化。", margin, warning), "period_basis");
	assert.equal(reason(tbea, "决定性证据在{{1}}，利润守住这条线，基准区间才有支撑。", negative), "threshold_basis");
	assert.match(body(tbea, "三季报毛利率{{1}}。后续关注{{2}}，尚不能判断是否触发。", margin, warning), /19.12%/);
	assert.match(body(tbea, "若未触发{{1}}，也不能证明增长兑现。", negative), /48亿元/);
	assert.doesNotMatch(body(tbea,"同时年内{{指标1}}。",ref("E5.1","chg_ytd")), /年内.*年初至今/);
});

test("海立股份实测：旧互动仅作标注日期的背景，行业估值与当日低点不能单独设交易线", () => {
	const headline = ref("E2.1","title"), low = ref("E1.1","low"), pe = ref("E3.1","PeTTM");
	assert.equal(reason(plan, "公司在互动平台澄清过冷却系统业务占比极低（见附随报道），概念炒作撑不住现在的估值。", headline), "stale_event");
	assert.match(body(plan,"{{日期1}}的互动问答只反映当时情况，仍需确认最新业务进展。",headline), /2025-12-31/);
	assert.equal(reason(plan,"反之若跌破{{1}}，就放弃抄底打算。",low),"price_basis");
	assert.equal(reason(plan,"均线在{{2}}，跌破今日低点{{1}}就止损。",low,ref("E7.1","MA_20")),"price_basis");
	assert.match(body(plan,"报价快照中的当日最低价为{{1}}。",low), /13.90 元/);
	assert.equal(reason(plan,"市盈率回落到接近行业{{1}}的水平再考虑入场。",pe),"valuation_basis");
	assert.equal(reason(plan,"预期市盈率{{1}}高于行业滚动市盈率{{2}}。",ref("E1.1","pe_fwd"),pe),"valuation_basis");
	assert.match(body(plan,"滚动市盈率{{1}}，行业同期参考约{{2}}。",ref("E1.1","pe_ratio"),pe), /17.63 倍/);
});

test("海立股份速览不重复同比标签，只有增速不能断言低基数", () => {
	const growth = ref("E6.1","NPParentCompanyYOY_Q");
	assert.equal(reason(plan,"{{指标1}}，利润更多是低基数下的修复。",growth),"unsupported_cause");
	const answer = body(plan,"单季净利同比 {{指标1}}，是否受低基数影响仍需核实。",growth);
	assert.equal(answer.match(/同比/g)?.length,1);
	assert.match(answer,/178.93%/);
	const yoy = ref("E6.1","NPParentCompanyYOY_Q");
	assert.equal(body(plan, "单季归母净利润同比高增{{指标1}}。", yoy).match(/同比/g)?.length, 1);
});

test("海立实测的估值指标不重名，估值倍率由正文两项引用计算", () => {
	const result = body(plan, "现价{{1}}对应市盈率{{2}}，家电行业滚动市盈率只有{{指标3}}，溢价接近三倍。",
		ref("E1.1","price"), ref("E1.1","pe_ratio"), ref("E3.1","PeTTM"));
	assert.equal(result.match(/行业滚动市盈率/g)?.length, 1);
	assert.match(result, /个股市盈率约为行业的 3\.55 倍/);
	assert.doesNotMatch(result, /溢价接近三倍/);
});

test("两股比较：滚动利润换算亿元，拒绝跨期、累计混比和仅凭规模判断盈利能力", () => {
	const profit = "NPParentCompanyOwnersTTM", a = ref("E4.2",profit), b = ref("E4.1",profit);
	const text = "近十二个月归母净利分别为{{1}}与{{2}}。";
	const out = body(pair,text,a,b);
	assert.match(out, /2.41 亿元.*40.12 亿元/);
	assert.doesNotMatch(out, /241458241|4012223416/);
	assert.equal(reason(pair,text+"特变电工盈利能力更强。",a,b),"profit_basis");
	assert.equal(reason(pair,text+"特变电工盈利能力更强。",a,b,ref("E6.1","ROEWeighted")),"profit_basis");
	assert.equal(reason(pair,text,ref("E4.3",profit),b),"profit_basis");
	assert.equal(reason(pair,text,a,ref("E4.1","NPParentCompanyOwners")),"profit_basis");
});

test("速览保留证据行号和原值，混合问题仍按完整计划执行", () => {
	assert.ok(simpleEntry("特变电工现在能买吗？",tbea));
	assert.ok(simpleEntry("海立股份如何？现在能买吗？",{ ...plan, benchmarks: [] }));
	for (const q of ["机构目标价多少，现在能买吗", "和上次相比，现在能买吗", "公司有什么风险，能买吗"])
		assert.ok(!simpleEntry(q,tbea));
	const out = briefEvidence(rows,plan,date);
	assert.match(out,/E1.1.*price=14.06/);
	assert.match(out,/E3.1.*PeTTM=17.6273/);
	assert.doesNotMatch(out,/光刻机|sh600089|2026-06-30/);
});
