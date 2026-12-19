import { reportValue } from "../annual.ts";
import type { DecisionContext } from "../decision.ts";
import { lookup, type EvidenceRow, type Fact, type VerifiedReply } from "../structured-reply.ts";
import { noticesFor } from "./events.ts";
import { asksTrade, type Plan } from "../routes.ts";

// Restrict the compact evidence request to single-company questions about production disruption.
// Explicit comparisons, intraday questions and multi-topic requests keep the normal data plan.
export function focusedIncident(plan: Plan, question: string) {
	return plan.kind === "decision" && plan.time === "current" && plan.codes.length === 1 &&
		!plan.movement && plan.compare !== "today" &&
		/火灾|火情|爆炸|停产事故|厂区事故/.test(question) && /生产|复产|影响|交付|产能/.test(question) &&
		asksTrade(question) && !/板块|同行|行业|对比|指数|大盘|沪深|上证|深证|同业|资金流向|技术面|均线|分时|概率|回购|分红|机构|比较|相比|上次|近[一二三四五六七八九十\d]+[日周月天]|具体日期|\d{4}-\d{2}/.test(question);
}

export function incidentReview(ctx: DecisionContext, deep: boolean, instant: number) {
	const event = /火灾|火情/.test(ctx.question) ? /火灾|火情/ : /爆炸/.test(ctx.question) ? /爆炸/ : /停产|事故/;
	const notice = noticesFor(ctx, instant).find(f => event.test(f.inline));
	if (!notice) return;
	const rows = [...ctx.rows.values()].filter(r => r.code === ctx.code && r.date && r.date <= ctx.date);
	const pick = (row: EvidenceRow | undefined, field: string) => {
		if (!row) return;
		const fact = lookup({ row: row.id, field }, ctx.rows, ctx.plan, ctx.date);
		return typeof fact !== "string" && fact.code === ctx.code ? fact : undefined;
	};
	const quote = rows.filter(r => r.source.tool === "tunmeng_market_quotes")
		.sort((a, b) => b.time!.localeCompare(a.time!))[0];
	const price = pick(quote, "price");
	if (!price || !price.currency || !(Number(quote?.cells.price) > 0)) return;
	const parts: VerifiedReply["analysis"] = [];
	const add = (section: string, text: string, facts: Fact[]) =>
		parts.push({ section, text, facts, displayed: facts.map(f => f.key), order: 100 + parts.length });
	if (ctx.plan.compare === "recent") {
		const change = pick(quote, "chg_5d");
		if (!change || !Number.isFinite(Number(quote?.cells.chg_5d))) return;
		add("盘面", "截至 " + price.time + "，报价 **" + price.inline + "**，" + change.metric + "。涨跌幅无法单独说明停产损失。", [price, change]);
	}
	const message = "公司公告《" + notice.inline + "》（" + notice.time!.slice(0, 10) +
		"）。仅凭标题无法核实受影响产能占比、停工时间或实际损失。";
	if (!deep) {
		add("理由", message, [notice]);
		add("下一步", "先核对受影响产线、替代生产和订单交付。若其他产线能按期交付，影响可能有限。若停工延长并拖累回款，需重新评估持有风险。", [notice]);
		return { parts, notice, price };
	}
	const checks = rows.filter(r => r.source.publication && r.cells["类型"] === "验证" &&
		/年报/.test(r.cells["窗口"]) && /毛利率|营收|净利润/.test(r.cells["触发条件"]));
	const check = checks.length === 1 && pick(checks[0], "触发条件");
	const end = rows.filter(r => r.source.view === "finance" && r.cells.NetOperateCashFlow)
		.map(r => r.date!).sort().at(-1);
	if (!check || !check.context || !end || !/-(03|06|09|12)-/.test(end)) return;
	const profit = reportValue(ctx, "NPParentCompanyOwners", end), cash = reportValue(ctx, "NetOperateCashFlow", end);
	if (!cash || !profit) return;
	const published = checks[0].source.publication!;
	const caution = published.evidenceThrough < notice.time!.slice(0, 10)
		? "基线取证早于这份公告，情景差幅未按本次公告重估。" : "情景差幅不能直接衡量事故损失。";
	add("假设", "继续持有需要验证生产能否恢复、订单能否按期交付。" + message + "\n\n截至 " + end +
		"，年内累计归母净利润 **" + profit.fact.inline + "**，经营现金流净额 **" + cash.fact.inline +
		"**。这些数据无法证明后续修复支出能被覆盖。" + caution, [notice, profit.fact, cash.fact]);
	add("预案", check.context + " · " + check.inline + "\n\n" +
		"- **兑现后** 复产和交付获确认，且上述条件全部达标，再核对持有逻辑。\n" +
		"- **若延后** 实绩或交付资料不齐，等补充公告或定期报告，暂不认定达标。\n" +
		"- **若落空** 已确认交付持续受阻或核验条件未达标，重新估算盈利和现金流承压幅度。",
		[check, notice]);
	return { parts, notice, price };
}
