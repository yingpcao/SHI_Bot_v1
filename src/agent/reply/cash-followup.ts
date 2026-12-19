import { annualRule, cashWarning, compareAnnualReport, quarter } from "../annual.ts";
import type { DecisionContext } from "../decision.ts";
import type { DecisionSnapshot, ShownEvent } from "../notes.ts";
import { newSince, noticesFor } from "./events.ts";
import { lookup, type EvidenceRow, type Fact, type VerifiedReply } from "../structured-reply.ts";

// Only self-contained follow-ups about the previous single security may skip the model.
export function cashIntent(question: string, previous?: DecisionSnapshot) {
	const text = question.replace(/[\s，,。？?！!]/g, "");
	if (
		/^(?:你认为|你觉得|那|请问)?(?:今年)?(?:年报|全年)经营(?:活动)?现金流(?:量)?(?:净额)?(?:达到验证条件|达标|转正|回正)(?:的)?(?:概率|可能性|把握)(?:有)?(?:多大|多少|几成)(?:(?:什么情况|哪些信号|哪些情况)会改变你(?:的)?判断)?$/.test(
			text,
		)
	)
		return "followup";
	if (
		(previous?.cash || previous?.cashReview) &&
		/^(?:和|与|跟|比)?(?:上次|上轮|上一轮)(?:的)?(?:判断|建议|看法)?(?:相比|比)?(?:有什么变化|有何变化|有变化吗|变了吗|改变了吗)$/.test(
			text,
		)
	)
		return "change";
}

export function cashCheck(rows: Map<string, EvidenceRow>, code: string) {
	const checks = [...rows.values()].filter((row) => row.code === code && cashWarning(annualRule(row)));
	return checks.length === 1 ? checks[0] : undefined;
}

function evidence(ctx: DecisionContext, row: EvidenceRow, field: string) {
	const fact = lookup({ row: row.id, field }, ctx.rows, ctx.plan, ctx.date);
	if (typeof fact !== "string" && fact.code === ctx.code) return fact;
}

const amount = (value: number) => (value / 1e4).toFixed(2) + " 万元";

export function cashFollowup(ctx: DecisionContext, check: EvidenceRow, mode: "followup" | "change",
	shown: ShownEvent[] = [], instant = Infinity) {
	const rule = annualRule(check),
		source = evidence(ctx, check, "触发条件");
	if (!rule || !cashWarning(rule) || !source?.citation) return;
	const verified = compareAnnualReport(ctx, check);
	const { year } = rule;
	const facts: Fact[] = [source];
	const add = (f: Fact) => {
		if (!facts.some((o) => o.key === f.key)) facts.push(f);
	};
	const notices = noticesFor(ctx, instant);
	let price: Fact | undefined;
	for (const r of ctx.rows.values()) {
		if (r.code !== ctx.code || !r.date || r.date > ctx.date) continue;
		if (r.source.tool === "tunmeng_market_quotes" && Number(r.cells.price) > 0 && r.currency === "CNY")
			price = evidence(ctx, r, "price");
	}
	const related = notices
		.filter((f) => /收款|回款|应收|经营现金|现金流|业绩快报|业绩预告|年度报告|财务报表|保理/.test(f.inline))
		.sort((a, b) => b.time!.localeCompare(a.time!));
	const noticeKey = notices.length ? related.map((f) => f.time + f.inline).join("|") : undefined;
	const revision = source.citation + " " + source.inline;
	const id = check.cells["核验"];
	const before = ctx.previous?.cash;
	const analysis: VerifiedReply["analysis"] = [];
	const paragraphs: string[] = [];
	let state = "缺少可比财报，暂时无法评估转正可能性";
	let value: string | undefined;
	if (verified) {
		add(verified.fact);
		value = verified.fact.time + "|" + verified.value;
		if (verified.met !== undefined) {
			state = verified.status;
			paragraphs.push(year + " 年报经营现金流净额为 **" + verified.fact.inline + "**，以实绩代替概率估计。");
		} else {
			const recent = quarter(ctx, year + "-09-30", year + "-06-30");
			const history = [];
			for (const y of [Number(year) - 1, Number(year) - 2]) {
				const q = quarter(ctx, y + "-12-31", y + "-09-30");
				if (q) {
					history.push({ year: y, value: q.value });
					q.facts.forEach(add);
				}
			}
			const gap = -verified.value;
			const difficult = gap > 0 && recent && recent.value < gap && history.length === 2 && history.every((q) => q.value < 0);
			state = difficult
				? "年报经营现金流转正难度较大，历史样本有限，暂不量化概率"
				: "年报经营现金流仍待验证，可比证据不足以估计概率";
			paragraphs.push(year + " 年前三季度累计 **" + verified.fact.inline + "**。" + verified.note);
			if (recent) {
				recent.facts.forEach(add);
				paragraphs.push(
					"第三季度单季为 " +
						amount(recent.value) +
						(gap > 0 && recent.value > 0 ? "，转正所需净流入约为其 **" + (gap / recent.value).toFixed(2) + " 倍**" : "") +
						"。",
				);
			}
			if (history.length) paragraphs.push(history.map((q) => q.year + " 年第四季度为 " + amount(q.value)).join("，") + "。");
			paragraphs.push("实际回款加快、应收下降会改善判断，备货垫资增加或回款延后会削弱判断。");
		}
	}
	const snapshot: NonNullable<DecisionSnapshot["cash"]> = { year, id, revision, value, state, notices: noticeKey };
	let conclusion = state + "。";
	if (mode === "change" && before) {
		const changed = before.id !== id || before.year !== year || before.revision !== revision;
		const news = related.find((f) => before.notices !== undefined && !before.notices.split("|").includes(f.time + f.inline)
			&& newSince(f, ctx.previous, shown, instant));
		const lines: string[] = [];
		if (changed) conclusion = "核验基线已更新，需按新条件复核。";
		else if (!verified) conclusion = "本轮缺少同口径财报，暂时无法比较。";
		else if (news) {
			conclusion = "本轮查到新的相关公告，现金流判断需复核。";
			lines.push(news.time + "《" + news.inline + "》，标题不足以确认回款。");
			add(news);
		} else if (value !== before.value || state !== before.state) conclusion = "现金流核验有更新。" + state + "。";
		else if (noticeKey === undefined || before.notices === undefined || noticeKey !== before.notices)
			conclusion = "财报口径未变，公告覆盖不足，无法确认是否有其他变化。";
		else conclusion = "现金流判断维持不变。" + state + "。";
		if (verified) lines.push(verified.fact.time + " 经营现金流净额 " + verified.fact.inline + "。");
		if (
			price &&
			ctx.previous &&
			ctx.previous.currency === price.currency &&
			ctx.previous.price &&
			ctx.previous.priceTime &&
			price.time! >= ctx.previous.priceTime
		) {
			add(price);
			lines.push(
				ctx.previous.price === price.inline
					? "两次报价均为 " + price.inline + "。"
					: "报价从 " + ctx.previous.price + " 变为 " + price.inline + "，不直接验证回款。",
			);
		}
		if (verified?.met === undefined) lines.push("继续核对年末回款和年报实绩。");
		paragraphs.splice(0, paragraphs.length, lines.join(""));
	} else if (related.length && verified?.met === undefined) {
		add(related[0]);
		paragraphs.push("另有《" + related[0].inline + "》，需核实正文后再调整判断。");
	}
	analysis.push({ section: "结论", text: conclusion, facts, displayed: facts.map((f) => f.key), order: 0 });
	if (paragraphs.length) analysis.push({ section: "理由", text: paragraphs.join(""), facts: [], displayed: [], order: 1 });
	return {
		snapshot,
		reply: { analysis, facts: price ? [price] : [], gaps: [], issues: [] } satisfies VerifiedReply,
		partial: !verified,
	};
}
