import { annualRule, reportValue } from "../annual.ts";
import type { DecisionContext } from "../decision.ts";
import type { DecisionSnapshot, ShownEvent } from "../notes.ts";
import { lookup, type EvidenceRow, type Fact, type VerifiedReply } from "../structured-reply.ts";
import { newSince, noticesFor } from "./events.ts";

const eventWords = /火灾|火情|事故|停产|复产|受灾|理赔|受损|赔付|生产恢复|恢复生产/;
const cashWords = /经营现金|现金流|回款|应收|业绩预告|业绩快报|年度报告|财务报表/;

export function thresholdIntent(question: string, priorText: string) {
	const text = question.replace(/[\s，,。？?！!]/g, "");
	const match = /^(?:你认为|你觉得|那|请问)?(受(?:本次|此次|这次)?(?:火灾|事故|停产)影响)?(?:今年)?(?:年报|全年)经营(?:活动)?现金流(?:量)?(?:净额)?(?:达到验证条件|达标)(?:的)?(?:概率|可能性|把握)(?:有)?(?:多大|多少|几成)(?:(?:什么情况|哪些信号|哪些情况)会改变你(?:的)?判断)?$/.exec(text);
	if (!match || (match[1] && !eventWords.test(priorText))) return;
	return { incident: Boolean(match[1]) };
}

// Absence of a machine-readable rule alone is not evidence of a missing threshold.
// Leave cash-related compound, abbreviated and ambiguous checks to the normal review.
export function unrelatedChecks(rows: Map<string, EvidenceRow>, code: string) {
	const checks = [...rows.values()].filter(r => r.code === code && r.source.publication && r.cells["触发条件"]);
	if (!checks.length || checks.some(r => annualRule(r)?.field === "NetOperateCashFlow" ||
		/现金|回款|OCF|…/i.test(r.cells["触发条件"] + JSON.stringify(r.source.publication?.rules ?? {})))) return;
	return checks;
}

export function thresholdFollowup(ctx: DecisionContext, checks: EvidenceRow[], incident: boolean,
	mode: "followup" | "change", shown: ShownEvent[], instant: number) {
	const facts: Fact[] = [];
	const check = checks.find(r => r.cells["类型"] === "验证" && /年报/.test(r.cells["窗口"])) ??
		checks.find(r => r.cells["类型"] === "验证") ?? checks[0];
	const constraint = lookup({ row: check.id, field: "触发条件" }, ctx.rows, ctx.plan, ctx.date);
	if (typeof constraint === "string" || !constraint.citation) return;
	facts.push(constraint);
	const condition = constraint.citation + "|" + checks.map(r => [r.cells["核验"], r.cells["窗口"], r.cells["触发条件"]].join(" ")).join("|");
	const period = [...ctx.rows.values()].filter(r => r.code === ctx.code && r.source.tool === "tunmeng_fundamentals" &&
		r.source.view === "finance" && r.date && r.date <= ctx.date && r.cells.NetOperateCashFlow &&
		/-(03-31|06-30|09-30|12-31)$/.test(r.date)).map(r => r.date!).sort().at(-1);
	const flow = period && reportValue(ctx, "NetOperateCashFlow", period);
	const balance = period && reportValue(ctx, "CashEquivalents", period);
	const notices = noticesFor(ctx, instant);
	const relevant = notices.filter(f => cashWords.test(f.inline) || incident && eventWords.test(f.inline));
	const snapshot: NonNullable<DecisionSnapshot["cashReview"]> = {
		condition, incident, period, amount: flow ? String(flow.value) : undefined,
		notices: notices.length ? relevant.map(n => n.time + "|" + n.inline) : undefined,
	};
	const previous = ctx.previous?.cashReview;
	const lines: string[] = [];
	let conclusion = "当前基线未列出年报经营现金流的独立达标线，无法评估达标概率。";
	let partial = !flow || !notices.length;
	if (flow) facts.push(flow.fact);
	if (mode === "change" && previous) {
		const added = relevant.filter(f => !previous.notices?.includes(f.time + "|" + f.inline));
		const fresh = added.find(f => newSince(f, ctx.previous, shown, instant));
		if (condition !== previous.condition) conclusion = "核验基线已更新，仍未找到独立的经营现金流达标线。";
		else if (!flow || !previous.amount || !notices.length || !previous.notices || !period || period < (previous.period ?? "")) {
			conclusion = "财报或公告覆盖不足，无法确认上次判断是否需要调整。";
			partial = true;
		} else if (fresh) {
			conclusion = "有新的相关公告，需要复核" + (incident ? "事故对交付和回款的影响" : "现金流判断") + "。";
		} else if (period !== previous.period || snapshot.amount !== previous.amount) {
			conclusion = "财报数据有更新，仍缺少年报经营现金流达标线。";
		} else if (added.length || previous.notices.some(key => !snapshot.notices!.includes(key))) {
			conclusion = "财报数据未变，公告列表有差异，尚不能确定有新增进展。";
		} else conclusion = "判断维持不变。财报数据未变，本轮查到的相关公告也没有更新。";
		if (fresh) {
			facts.push(fresh);
			lines.push(fresh.time + "《" + fresh.inline + "》，仅凭标题无法确定影响。");
		}
		if (flow && (period !== previous.period || snapshot.amount !== previous.amount))
			lines.push(period + " 报告期经营现金流净额为 " + flow.fact.inline + "。");
		if (!conclusion.includes("达标线")) lines.push("基线仍无经营现金流达标线，无法评级。");
	} else {
		lines.push("基线中的" + (check.cells["类型"] || "核验") + "条件包括" + constraint.inline + "。");
		if (flow) {
			if (balance) facts.push(balance.fact);
			const periodLabel = period!.slice(0, 4) + ({ "03-31": " 年一季度", "06-30": " 年上半年", "09-30": " 年前三季度", "12-31": " 年全年" }[period!.slice(5)] ?? " 年");
			lines.push(periodLabel + "经营现金流净额为 **" + flow.fact.inline + "**" +
				(balance ? "，期末现金及现金等价物为 **" + balance.fact.inline + "**" : "") + "。");
		} else lines.push("本轮缺少可核实的经营现金流实绩。");
		if (!notices.length) lines.push("本轮公告列表未能核实。");
		if (relevant.length) lines.push("已查到相关公告，仅凭标题无法确认" + (incident ? "损失和复产安排" : "回款情况") + "。");
		else if (incident) lines.push("本轮公告标题未匹配该事故，影响有待核实。");
	}
	if (relevant.length && !facts.some(f => f.field === "title")) facts.push(relevant[0]);
	lines.push(incident ? "重点核对停产是否拖延交付和回款、修复支出及保险赔付。" : "下一步核对实际回款与年报实绩。");
	const reply: VerifiedReply = { facts: [], gaps: [], issues: [], analysis: [
		{ section: "结论", text: conclusion, facts, displayed: facts.map(f => f.key), order: 0 },
		{ section: "理由", text: lines.join(""), facts: [], displayed: [], order: 1 },
	] };
	return { snapshot, reply, partial };
}
