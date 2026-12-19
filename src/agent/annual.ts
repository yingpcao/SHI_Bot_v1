import { lookup, type EvidenceRow } from "./structured-reply.ts";
import type { DecisionContext } from "./decision.ts";

type Operator = "lt" | "lte" | "gt" | "gte";
type Metric = "NetOperateCashFlow" | "GrossIncomeRatio" | "OperatingRevenue" | "NPParentCompanyOwners";
export type AnnualRule = { year: string; field: Metric; op: Operator; threshold: number; warning: boolean };
const operators = new Map<string, Operator>([
	["<", "lt"],
	["低于", "lt"],
	["跌破", "lt"],
	["<=", "lte"],
	["≤", "lte"],
	["不高于", "lte"],
	[">", "gt"],
	["高于", "gt"],
	[">=", "gte"],
	["≥", "gte"],
	["不低于", "gte"],
	["至少", "gte"],
]);

// A supplied compound/invalid rule must never be reduced to one condition by the text fallback.
export function annualRule(row: EvidenceRow): AnnualRule | undefined {
	const year = /^(20\d\d)\s*年报(?:$|（|\()/.exec(row.cells["窗口"])?.[1];
	if (!year || row.source.tool !== "tunmeng_research_read") return;
	const rules = row.source.publication?.rules;
	const id = row.cells["核验"];
	let metric: string, op: Operator, unit: string, amount: number;
	if (rules && id && Object.hasOwn(rules, id)) {
		const rule = rules[id] as { any?: { all?: Record<string, unknown>[] }[] } | null;
		const any = rule?.any;
		if (!Array.isArray(any) || any.length !== 1 || !Array.isArray(any[0]?.all) || any[0].all.length !== 1) return;
		const term = any[0].all[0];
		if (
			!term ||
			typeof term.period !== "string" ||
			![year + "年", year + "年报", year + "年全年", year + "全年"].includes(term.period.replace(/\s/g, "")) ||
			typeof term.metric !== "string" ||
			typeof term.unit !== "string" ||
			typeof term.threshold !== "number" ||
			typeof term.op !== "string" ||
			!["gt", "gte", "lt", "lte"].includes(term.op)
		)
			return;
		metric = term.metric;
		unit = term.unit;
		op = term.op as Operator;
		amount = term.threshold;
	} else {
		const match =
			/^(?:(20\d\d)\s*年(?:全年)?)?\s*(归母净利润|经营(?:活动)?现金流(?:量)?净额|(?:综合)?毛利率|营业收入)\s*(>=|<=|<|>|≥|≤|至少|不低于|不高于|高于|低于|跌破)\s*(-?\d+(?:\.\d+)?)\s*(亿元|%)$/.exec(
				row.cells["触发条件"],
			);
		if (!match || (match[1] && match[1] !== year)) return;
		metric = match[2];
		op = operators.get(match[3])!;
		amount = Number(match[4]);
		unit = match[5];
	}
	const field = /^(综合)?毛利率$/.test(metric)
		? "GrossIncomeRatio"
		: metric === "营业收入"
			? "OperatingRevenue"
			: metric === "归母净利润"
				? "NPParentCompanyOwners"
				: /^经营(?:活动)?现金流(?:量)?净额$/.test(metric)
					? "NetOperateCashFlow"
					: undefined;
	if (!field || unit !== (field === "GrossIncomeRatio" ? "%" : "亿元")) return;
	const threshold = amount * (unit === "%" ? 1 : 1e8);
	if (!Number.isFinite(threshold)) return;
	return { year, field, threshold, op, warning: row.cells["类型"] === "预警" };
}

export function reportValue(ctx: DecisionContext, field: string, end: string) {
	const matches = [...ctx.rows.values()].filter(
		(r) =>
			r.code === ctx.code &&
			r.source.tool === "tunmeng_fundamentals" &&
			r.source.view === "finance" &&
			r.date === end &&
			end <= ctx.date &&
			(r.cells.EndDate || r.cells.reportEndDate) === end &&
			(field === "GrossIncomeRatio" || r.currency === "CNY") &&
			/^-?\d+(\.\d+)?$/.test(r.cells[field]),
	);
	if (new Set(matches.map((r) => Number(r.cells[field]))).size !== 1) return;
	const value = Number(matches[0].cells[field]);
	const fact = lookup({ row: matches[0].id, field }, ctx.rows, ctx.plan, ctx.date);
	if (typeof fact === "string" || !Number.isFinite(value)) return;
	return { value, fact };
}

export function cashWarning(rule?: AnnualRule) {
	return rule?.field === "NetOperateCashFlow" && rule.warning && rule.op === "lt" && rule.threshold === 0;
}

export function compareAnnualReport(ctx: DecisionContext, check: EvidenceRow) {
	const rule = annualRule(check);
	if (!rule) return;
	const { year, field, threshold, op, warning } = rule;
	const actual = reportValue(ctx, field, year + "-12-31");
	if (actual) {
		const { fact, value } = actual;
		const met =
			op === "lt"
				? value < threshold
				: op === "lte"
					? value <= threshold
					: op === "gt"
						? value > threshold
						: value >= threshold;
		const status = cashWarning(rule)
			? value < 0
				? "全年仍为净流出，触发预警，转正目标落空"
				: value === 0
					? "全年恰好为零，未触发负值预警，也未转正"
					: "全年经营现金流已转正，未触发负值预警"
			: warning
				? met
					? "已触发预警"
					: "未触发预警"
				: met
					? "达到单项核验条件"
					: "未达到单项核验条件";
		return { fact, value, met, status, note: undefined };
	}
	if (
		field === "GrossIncomeRatio" ||
		[...ctx.rows.values()].some(
			(r) =>
				r.code === ctx.code &&
				r.source.view === "finance" &&
				r.date === year + "-12-31" &&
				r.cells[field] &&
				r.currency === "CNY",
		)
	)
		return;
	const interim = reportValue(ctx, field, year + "-09-30");
	if (!interim) return;
	const delta = (threshold - interim.value) / 1e8;
	const lower = warning ? op === "lt" || op === "lte" : op === "gt" || op === "gte";
	if (!lower) return;
	const strict = warning ? op === "lte" : op === "gt";
	const note =
		cashWarning(rule) && delta > 0
			? "第四季度净流入须超过 " +
				(-interim.value).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) +
				" 元（约 " +
				delta.toFixed(2) +
				" 亿元），全年才能转正。恰好抵消缺口只会使全年归零。"
			: delta > 0
				? "第四季度" +
					(strict ? "需超过约 " : "仍需贡献约 ") +
					delta.toFixed(2) +
					" 亿元才能" +
					(warning ? "避免触发预警。" : "达到年报门槛。")
				: "前三季度累计值已到门槛附近或以上，仍须核实全年实绩。";
	return { fact: interim.fact, value: interim.value, note, status: "待验证", met: undefined };
}

// The annual goal and the downside warning are different predicates, including at zero.
export function cashPlan() {
	return "- **兑现后** 全年为正，再看回款能否持续。\n- **若延后** 年报尚未披露或数据不齐，等同口径实绩再判定。\n- **若落空** 全年为负即触发预警，即使单季改善也要重新评估资金占用。全年为零则未转正，也未触发负值预警。";
}

export function quarter(ctx: DecisionContext, end: string, preceding: string) {
	const field = "NetOperateCashFlow";
	const single = reportValue(ctx, field + "_Q", end);
	if (single) return { value: single.value, facts: [single.fact] };
	const cumulative = reportValue(ctx, field, end),
		before = reportValue(ctx, field, preceding);
	if (!cumulative || !before) return;
	return { value: cumulative.value - before.value, facts: [cumulative.fact, before.fact] };
}
