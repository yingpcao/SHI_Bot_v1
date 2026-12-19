import { Type, type Static } from "typebox";
import { reference, lookup, usableProse, type Fact, type EvidenceRow, type VerifiedReply } from "./structured-reply.ts";

import { annualRule, cashPlan, cashWarning, compareAnnualReport, reportValue } from "./annual.ts";
import { subjectiveRating, unsupportedCoverage } from "./reply/meaning.ts";
import type { Plan } from "./routes.ts";
import type { DecisionSnapshot } from "./notes.ts";

export const decisionTools = {
	scenario: "tunmeng_scenario_return",
	thesis: "tunmeng_thesis_review",
	diff: "tunmeng_decision_diff",
} as const;
type Part = VerifiedReply["analysis"][number];
type Ref = Static<typeof reference>;
export type DecisionContext = {
	code: string;
	date: string;
	question: string;
	rows: Map<string, EvidenceRow>;
	plan: Plan;
	previous?: DecisionSnapshot;
};

const id = Type.String({ pattern: "^[BE][1-9][0-9]*\\.[1-9][0-9]*$" });
const sentence = Type.String({ minLength: 2, maxLength: 100, description: "简短判断，数字与日期由程序根据引用补充。" });
export const scenarioSchema = Type.Object(
	{
		priceRow: Type.Optional(id),
		scenarioRows: Type.Optional(Type.Array(id, { minItems: 1, maxItems: 5, uniqueItems: true })),
	},
	{ additionalProperties: false },
);
export const thesisSchema = Type.Object(
	{
		thesis: sentence,
		support: reference,
		counter: reference,
		check: reference,
		confirm: sentence,
		delay: sentence,
		fail: sentence,
		probability: Type.Optional(
			Type.Object(
				{
					reason: sentence,
					raise: sentence,
					lower: sentence,
					direction: Type.Optional(
						Type.Union([Type.Literal("偏低"), Type.Literal("中等"), Type.Literal("偏高"), Type.Literal("未知")]),
					),
				},
				{
					additionalProperties: false,
					description: "仅用户询问经营事件时。提交证据及上下调条件，省略 direction。方向由程序核对同口径实绩后生成。",
				},
			),
		),
	},
	{ additionalProperties: false },
);
export const diffSchema = Type.Object({}, { additionalProperties: false });

function line(section: string, text: string, facts: Fact[]): Part {
	return { section, text, facts, displayed: facts.map((f) => f.key), order: 100 };
}
function evidence(ctx: DecisionContext, ref: Ref) {
	const fact = lookup(ref, ctx.rows, ctx.plan, ctx.date);
	if (typeof fact === "string") throw new Error(ref.row + " " + ref.field + " 引用无效，" + fact);
	if (fact.code !== ctx.code) throw new Error("只能核对本轮同一只证券的资料。");
	return fact;
}
function prose(text: string) {
	const safe = usableProse(text.replace(/(?<![a-zA-Z\d.])3C(?=产品|电子|订单|行业|需求|业务|设备|产业|客户)/g, "消费电子"));
	if (!safe || subjectiveRating(text, "概率") || unsupportedCoverage(text) || /概率|胜率|百分之|[一二三四五六七八九十]成|必然|一定会|保证|稳赚|翻倍|买定/.test(text))
		throw new Error("假设与预案用条件句，不填数字、概率或保证性表述。");
	return safe.replace(/[。；]+$/, "");
}

function price(ctx: DecisionContext, priceRow?: string) {
	const quotes = [...ctx.rows.values()]
		.filter(
			(r) =>
				r.code === ctx.code &&
				r.source.tool === "tunmeng_market_quotes" &&
				r.date &&
				r.date <= ctx.date &&
				Number(r.cells.price) > 0,
		)
		.sort((a, b) => b.time!.localeCompare(a.time!));
	const row = quotes[0];
	if (!row || !Number.isFinite(Number(row.cells.price)) || (priceRow && row.id !== priceRow))
		throw new Error("需同股本轮最新有效的报价快照，不能用成本、前收或其他证券替代。");
	const fact = evidence(ctx, { row: row.id, field: "price" });
	if (!fact.currency) throw new Error("参考价币种不明。");
	return { value: Number(row.cells.price), fact };
}

function percent(v: number) {
	if (!Number.isFinite(v * 100)) throw new Error("价格或分红费用超出计算范围。");
	return (v > 0 ? "+" : "") + (100 * v).toFixed(2) + "%";
}
const units: Record<string, string> = { CNY: "元", USD: "美元", HKD: "港元" };

// No numbers are accepted from the model. Price, cash flows and holding period have separate roles.
function assumptions(question: string, currency: string) {
	const unit = units[currency];
	const amount = (label: string) => {
		const match = [
			...question.matchAll(
				new RegExp(label + "\\s*(?:为|是|按|=|：)?\\s*(\\d+(?:\\.\\d+)?)\\s*(港元|美元|元|CNY|HKD|USD)(?![\\d%％])", "gi"),
			),
		];
		if (!match.length) {
			if (new RegExp(label + "\\s*(?:为|是|按|=|：)?\\s*[-+\\d.]").test(question))
				throw new Error("请用单个金额和明确币种说明期末价、每股分红或费用。");
			return;
		}
		if (/^\s*(?:至|到|或|[-~–—])\s*\d/.test(question.slice(match[0].index! + match[0][0].length)))
			throw new Error("同一试算只接受单个金额。");
		if (match.length !== 1 || ![currency, unit].includes(match[0][2].toUpperCase()) || !Number.isFinite(Number(match[0][1])))
			throw new Error("题设金额不唯一或与参考价币种不符。");
		return Number(match[0][1]);
	};
	const periods = [
		...question.matchAll(
			/(?:未来|持有|观察期|期限)\s*(?:为)?\s*([一二三四五六七八九十半两\d]+个?(?:交易日|天|周|月|季度|年))/g,
		),
	].map((m) => m[1]);
	const period = periods[0];
	if (new Set(periods).size > 1 || (period && /^0+(?!\d)/.test(period))) throw new Error("请明确一个有效持有期。");
	const dividend = amount("每股(?:现金)?分红"),
		fee = amount("每股(?:费用|税费|手续费)");
	const target = amount("(?:假设|如果|按|设)?期末(?:股)?价");
	if ((dividend !== undefined || fee !== undefined || target !== undefined) && !period)
		throw new Error("使用期末价、分红或费用试算时请先明确持有期。");
	if (target === 0 || !unit) throw new Error("期末价格或币种无法核定。");
	return { period, dividend, fee, target, unit };
}

export function scenarioReturn(ctx: DecisionContext, args: Static<typeof scenarioSchema>) {
	const { value, fact } = price(ctx, args.priceRow);
	const { period, dividend, fee, target, unit } = assumptions(ctx.question, fact.currency!);
	const facts = [fact];
	const ids =
		args.scenarioRows ??
		(target === undefined
			? [...ctx.rows.values()]
					.filter((r) => r.source.tool === "tunmeng_research_read" && r.code === ctx.code && r.cells["合理价值区间"])
					.map((r) => r.id)
					.slice(0, 5)
			: []);
	const results: string[] = [];
	const gain = (v: number) => percent((v - value + (dividend ?? 0) - (fee ?? 0)) / value);
	if (target !== undefined) results.push("用户假设期末价 " + target + " " + unit + "，对应 **" + gain(target) + "**");
	for (const id of ids) {
		const range = evidence(ctx, { row: id, field: "合理价值区间" });
		if (!range.baseline || !range.citation || range.currency?.toUpperCase() !== fact.currency!.toUpperCase() || !range.context)
			throw new Error("情景必须来自同币种的已发布基线。");
		const parsed = /^(\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)\s*(元|人民币|美元|港元|USD|CNY|HKD)?(?:\/股)?$/.exec(
			range.inline,
		);
		if (
			!parsed ||
			!(Number(parsed[1]) > 0 && Number(parsed[1]) <= Number(parsed[2]) && Number.isFinite(Number(parsed[2]))) ||
			(parsed[3] && ![unit, fact.currency, fact.currency === "CNY" ? "人民币" : ""].includes(parsed[3]))
		)
			throw new Error("无法核定情景上下界或单位。");
		facts.push(range);
		results.push(
			range.context + " " + range.inline + "，对应 **" + gain(Number(parsed[1])) + " 至 " + gain(Number(parsed[2])) + "**",
		);
	}
	if (!results.length) throw new Error("缺少已发布情景。可提供持有期与假设期末价，不能用历史高点或机构目标价自动补齐。");
	const basis = period
		? "按用户给出的" + period + "试算" + (ids.length ? "，假设届时达到各情景估值" : "")
		: "未设期限，仅列与情景估值的差幅，不能据此预测持有收益";
	const costs =
		dividend === undefined && fee === undefined
			? "仅计价差，未计分红及税费"
			: "按用户题设，" +
				[
					dividend === undefined ? "未计分红" : "每股分红 " + dividend + " " + unit,
					fee === undefined ? "未计费用" : "每股费用 " + fee + " " + unit,
				].join("，") +
				"，其他税费未计";
	return line(
		"测算",
		"参考 " +
			fact.time +
			" 报价快照 **" +
			fact.inline +
			"**。" +
			basis +
			"。" +
			costs +
			"。\n\n" +
			results.map((s) => "- " + s).join("\n"),
		facts,
	);
}

export function thesisReview(ctx: DecisionContext, args: Static<typeof thesisSchema>) {
	const checkRow = ctx.rows.get(args.check.row.trim());
	if (checkRow?.cells["触发条件"] && args.check.field === "成立条件" && !checkRow.cells["成立条件"])
		throw new Error(args.check.row + " 是核验行。check.field 请用「触发条件」，文字中用年报、消费电子等表述，不填数字。");
	const thesis = prose(args.thesis);
	const [support, counter, check] = [args.support, args.counter, args.check].map((ref) => evidence(ctx, ref));
	if (support.key === counter.key || (support.field === counter.field && support.time === counter.time))
		throw new Error("支持与反证需引用不同事实。");
	if (support.key === check.key || counter.key === check.key) throw new Error("核验条件与支持或反向证据应分开引用。");
	if (!["触发条件", "成立条件", "appointmentDate", "disclosureDate"].includes(check.field))
		throw new Error("验证节点请引用基线的触发条件、成立条件或财报披露字段。");
	const row = ctx.rows.get(args.check.row.trim())!;
	if (check.baseline !== true && row.source.view !== "disclosure") throw new Error("缺少披露日期来源。");
	const window = check.field === "触发条件" ? row.cells["窗口"] && check.context : check.baseline ? undefined : check.inline;
	const verified = compareAnnualReport(ctx, row);
	const status = verified?.status ?? "待验证";
	const cash = cashWarning(annualRule(row));
	const show = (f: Fact) => (f.time && !f.baseline ? f.time + " " : "") + f.metric;
	const parts = [
		line(
			"假设",
			"**" +
				status +
				"** " +
				(cash ? "核验全年经营现金流能否转正" : thesis) +
				"。\n\n- 支持线索 · " +
				show(support) +
				"\n- 反向线索 · " +
				show(counter),
			[support, counter],
		),
		line(
			"预案",
			(window || "验证时间待确认") +
				(check.baseline ? " · " + check.inline : "（按披露安排复核）") +
				(verified
					? "\n\n" +
						(verified.note ? "前三季度累计 · " : "年报实绩 · ") +
						show(verified.fact) +
						"。" +
						(verified.note ?? "这里只核对上述单项条件。")
					: "") +
				"\n\n" +
				(verified?.met !== undefined
					? "已取得同口径实绩，按上述结果复核。"
					: cash
						? cashPlan()
						: "- **兑现后** " +
							prose(args.confirm) +
							"。\n- **若延后** 尚无完整实绩时，" +
							prose(args.delay) +
							"。\n- **若落空** " +
							prose(args.fail) +
							"。"),
			verified ? [check, verified.fact] : [check],
		),
	];
	const p = args.probability;
	if (p) {
		if (
			!/概率|胜率|几成|可能性|多大把握/.test(ctx.question) ||
			/(?:不要|不必|无需|不用|别).{0,8}(?:概率|胜率|几成|可能性)/.test(ctx.question)
		)
			throw new Error("本轮未询问概率，请省略 probability。");
		const reason = prose(p.reason),
			raise = prose(p.raise),
			lower = prose(p.lower);
		const deadline = window?.match(/(20\d\d)-(\d\d)(?:-(\d\d))?/)?.[0];
		const rule = annualRule(row);
		const targets = [
			[/现金流|回款/, "NetOperateCashFlow"],
			[/毛利率/, "GrossIncomeRatio"],
			[/营收|营业收入/, "OperatingRevenue"],
			[/归母净利|净利润/, "NPParentCompanyOwners"],
		] as const;
		const asked = targets.filter(([pattern]) => pattern.test(ctx.question));
		const bound = rule && asked.length === 1 && asked[0][1] === rule.field &&
			!/(?:盈利概率|赚钱|获利|胜率|股价|上涨|下跌|收益率|同比|增速|单季)/.test(ctx.question) &&
			![...ctx.question.matchAll(/(20\d\d)\s*年(?:报|全年)/g)].some(m => m[1] !== rule.year);
		if (!bound) {
			parts.push(line("概率", "所问事件没有匹配的单项年报核验条件，无法评级，暂不量化。盈利概率仍未知。", [check]));
			return parts;
		}
		if (verified?.met !== undefined) {
			parts.push(
				line("概率", "年报已披露，" + verified.status + "。直接核对实绩，不再估算该条件的概率。", [check, verified.fact]),
			);
			return parts;
		}
		// A model-supplied direction cannot change the result for identical evidence.
		const [recent, prior] = [support, counter].sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
		let estimate = "可比证据不足，无法评级，暂不量化。";
		if (recent.field === rule.field && prior.field === rule.field && recent.time && prior.time &&
			recent.time.startsWith(rule.year + "-") && prior.time === String(Number(rule.year) - 1) + recent.time.slice(4) &&
			recent.currency === prior.currency && deadline && deadline >= ctx.date.slice(0, deadline.length)) {
			const latest = reportValue(ctx, rule.field, recent.time), old = reportValue(ctx, rule.field, prior.time);
			if (latest && old) {
				const trend = latest.value > old.value ? "上升" : latest.value < old.value ? "下降" : "持平";
				estimate = recent.label + "较上年同期" + trend + "，单次同比不足以判断全年达标概率，暂不量化。";
			}
		}
		parts.push(
			line(
				"概率",
				"仅评估上述经营假设在验证窗口内兑现的可能性。" +
					estimate +
					reason +
					"。若" +
					raise +
					"，判断上调。若" +
					lower +
					"，判断下调。盈利概率仍未知。",
				[support, counter, check],
			),
		);
	}
	return parts;
}

export function earningsReview(ctx: DecisionContext, check: EvidenceRow) {
	const rule = annualRule(check);
	if (!rule || !cashWarning(rule)) return;
	const verified = compareAnnualReport(ctx, check);
	if (!verified?.fact.time) return;
	const profit = reportValue(ctx, "NPParentCompanyOwners", verified.fact.time);
	if (!profit) return;
	const source = evidence(ctx, { row: check.id, field: "触发条件" });
	const text = verified.met === undefined ? "核对全年经营现金流能否转正" : verified.status;
	return [
		line(
			"假设",
			"**" +
				text +
				"**。截至 " +
				verified.fact.time +
				"，本年累计归母净利润 **" +
				profit.fact.inline +
				"**，同期经营现金流净额 **" +
				verified.fact.inline +
				"**。" +
				(profit.value > 0 && verified.value < 0
					? "公司账面盈利，经营活动仍在消耗现金。"
					: "需结合应收款和存货变化评估回款质量。"),
			[profit.fact, verified.fact],
		),
		line(
			"预案",
			source.context +
				" · " +
				source.inline +
				"。" +
				(verified.note ? verified.note + "\n\n" + cashPlan() : "年报已经披露，按实际结果复核。"),
			[source, verified.fact],
		),
	];
}

export function decisionIndicators(code: string, facts: Fact[], rows: Map<string, EvidenceRow>) {
	const fields = ["NetOperateCashFlow", "NPParentCompanyOwners", "GrossIncomeRatio", "OperatingRevenue", "NPParentCompanyYOY"];
	return fields.flatMap((field) => {
		const matches = facts
			.filter((f) => {
				if (f.code !== code || f.field !== field || !f.time) return false;
				const row = rows.get(f.key.split(".").slice(0, 2).join("."));
				return row?.source.view === "finance" && (row.cells.EndDate || row.cells.reportEndDate) === f.time;
			})
			.sort((a, b) => b.time!.localeCompare(a.time!));
		const latest = matches[0];
		return latest ? [{ field, period: latest.time!, value: latest.inline, currency: latest.currency }] : [];
	});
}

export function decisionDiff(ctx: DecisionContext) {
	const prev = ctx.previous;
	if (!prev || prev.date > ctx.date || prev.code !== ctx.code) throw new Error("同一会话没有这只证券已完整交付的历史判断。");
	const lines = ["上次（" + prev.date + "）" + prev.conclusion];
	const facts: Fact[] = [];
	if (prev.price && prev.currency) {
		const { fact } = price(ctx);
		if (prev.currency !== fact.currency || !fact.time || !prev.priceTime || fact.time < prev.priceTime)
			throw new Error("新旧报价币种或时序不一致。");
		facts.push(fact);
		lines.push(
			prev.price === fact.inline
				? "两次报价快照均为 " + fact.inline + "。"
				: "报价快照从 " + prev.price + " 变为 " + fact.inline + "。价格变化本身不能验证经营假设。",
		);
	}
	// Compare like reporting periods only. Do not compare a year-to-date flow against an annual total.
	for (const old of prev.indicators ?? []) {
		const rows = [...ctx.rows.values()]
			.filter(
				(r) =>
					r.code === ctx.code &&
					r.source.tool === "tunmeng_fundamentals" &&
					r.source.view === "finance" &&
					r.date &&
					r.date <= ctx.date &&
					r.date > old.period &&
					r.date.slice(5) === old.period.slice(5) &&
					(r.cells.EndDate || r.cells.reportEndDate) === r.date &&
					r.currency === old.currency &&
					/^-?\d+(\.\d+)?$/.test(r.cells[old.field]),
			)
			.sort((a, b) => b.date!.localeCompare(a.date!));
		if (!rows.length || rows.some((r) => r.date === rows[0].date && r.cells[old.field] !== rows[0].cells[old.field])) continue;
		const fact = evidence(ctx, { row: rows[0].id, field: old.field });
		if (fact.inline === old.value) continue;
		facts.push(fact);
		lines.push(fact.label + "从 " + old.period + " 的 " + old.value + " 变为 " + fact.time + " 的 " + fact.inline + "。");
		if (facts.length >= 3) break;
	}
	if (prev.watch) lines.push("上次关注 · " + prev.watch);
	return line("变化", lines.join("\n\n"), facts);
}
