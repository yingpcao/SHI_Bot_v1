import type { Plan } from "../routes.ts";
import { verifyReply, type EvidenceRow, type VerifiedReply } from "../structured-reply.ts";
import { isAShareStock } from "../market/tools.ts";
import { oldHeadline } from "./judgment.ts";
import { entryQuestion } from "../entry-intent.ts";
export { entryQuestion } from "../entry-intent.ts";

// Only narrow the initial bundle for a standalone entry question. Other intents,
// including mixed movement requests, stay on the full evidence route.
export function simpleEntry(question: string, plan: Plan) {
	return plan.kind === "decision" && plan.time === "current" && plan.codes.length === 1 &&
		isAShareStock(plan.codes[0]) && !plan.movement && !plan.compare && !plan.window &&
		!plan.benchmarks?.length && plan.scenes.every(s => s === "timing" || s === "valuation" || s === "drawdown") && entryQuestion(question);
}

const fields: Record<string, string[]> = {
	tunmeng_market_quotes: ["price", "change_percent", "pe_ratio", "pb_ratio", "chg_5d", "chg_20d"],
	profile: ["industry", "business"],
	finance: ["NPParentCompanyOwners", "NPParentCompanyYOY", "NPParentCompanyYOY_Q", "NPParentCompanyCutYOY_Q",
		"GrossIncomeRatio", "OperatingRevenueGrowRate_Q", "NetOperateCashFlow"],
	technical: ["MA_20", "MA_60", "ma.MA_20", "ma.MA_60"],
	flow: ["MainNetFlow5D", "MainNetFlow20D"],
	notice_list: ["title"],
	valuation: ["PeTTM", "PbLF"],
};

// This is a projection of the model's copy only. Keep row ids and original
// field names so the same verifier, repair and audit paths still apply.
export function briefEvidence(rows: Map<string, EvidenceRow>, plan: Plan, date: string) {
	const allowed = new Set([...plan.codes, ...plan.benchmarks ?? []]);
	const lines = ["本轮速览摘录。每行依次为引用行号、代码、名称、日期、字段原值。其他字段未展示，不推断其不存在。"];
	for (const [view, names] of Object.entries(fields)) {
		const selected = [...rows.values()].filter(row => (row.source.view || row.source.tool) === view &&
			row.code && allowed.has(row.code) && (!row.date || row.date <= date) &&
			(view !== "notice_list" || row.date && !oldHeadline(row.date, date)))
			.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
		const seen = new Set<string>();
		const values: string[] = [];
		for (const row of selected) {
			const cells = names.filter(key => {
				const id = row.code + ":" + key;
				const raw = row.cells[key];
				if (!raw || /^(?:-|—|null|N\/A|暂无|无数据)$/i.test(raw) || key !== "title" && seen.has(id)) return false;
				seen.add(id);
				return true;
			}).map(key => key + "=" + row.cells[key]);
			if (cells.length) values.push("| " + [row.id, row.code, row.cells.name || "-", row.time || "-", ...cells].join(" | ") + " |");
			if (view === "notice_list" && values.length >= 3) break;
		}
		if (values.length) lines.push("### " + selected[0].source.tool + " " + view, ...values);
		else if (view === "tunmeng_market_quotes" || view === "finance" || view === "valuation" && plan.scenes.includes("valuation"))
			lines.push(view + " 本轮未取得可展示的数值，不据此作结论。");
	}
	return lines.join("\n");
}

// This fallback gives the reader something concrete to check even when the
// model's proposed trading threshold was rejected or the repair timed out.
export function briefNextStep(rows: Map<string, EvidenceRow>, plan: Plan, date: string) {
	const candidates = [...rows.values()].filter(row => row.code === plan.codes[0] && row.date && row.date <= date);
	const triggers = candidates.filter(row => row.source.tool === "tunmeng_research_read" &&
		row.cells["类型"] === "证伪" && /(?:年报|季度|半年报).{0,18}(?:利润|毛利率)/.test(row.cells["触发条件"] ?? ""));
	if (triggers.length === 1) {
		const reply = verifyReply({ analysis: [{ section: "下一步", text: "等对应财报披露，核对是否触发{{1}}。评估增长还要看利润能否持续改善。",
			evidence: [{ row: triggers[0].id, field: "触发条件" }] }] }, rows, plan, date);
		if (reply.analysis.length) return reply.analysis[0];
	}
	const finance = candidates.filter(row => row.source.tool === "tunmeng_fundamentals" && row.source.view === "finance")
		.sort((a, b) => b.date!.localeCompare(a.date!));
	for (const row of finance) {
		for (const [field, text] of [
			["GrossIncomeRatio", "等下一份财报，先看毛利率能否维持或好于最近一期的{{1}}，再看利润改善能否延续。"],
			["NPParentCompanyYOY_Q", "等下一份财报，核对最近披露的{{指标1}}能否延续，并核对经营现金流。"],
			["NPParentCompanyYOY", "等下一份财报，核对最近披露的{{指标1}}是否改善，并核对经营现金流。"],
		]) {
			if (!/^-?\d+(?:\.\d+)?$/.test(row.cells[field] ?? "")) continue;
			const reply = verifyReply({ analysis: [{ section: "下一步", text, evidence: [{ row: row.id, field }] }] }, rows, plan, date);
			if (reply.analysis.length) return reply.analysis[0];
		}
	}
	return {
		section: "下一步", text: "先核对最新财报里的利润、毛利率和经营现金流，再评估是否值得买入。当前缺少可引用的财务数据。",
		facts: [], displayed: [], order: 0,
	} satisfies VerifiedReply["analysis"][number];
}
