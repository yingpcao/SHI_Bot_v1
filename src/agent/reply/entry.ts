import { lookup, type EvidenceRow, type Fact, type Reply, type VerifiedReply } from "../structured-reply.ts";
import type { Plan } from "../routes.ts";
import { briefNextStep } from "./brief.ts";

type Part = VerifiedReply["analysis"][number];
type Rows = Map<string, EvidenceRow>;
const part = (section: string, text: string, ...facts: Fact[]): Part =>
	({ section, text, facts, displayed: facts.map(f => f.key), order: 0 });
const unique = <T>(items: T[]) => items.length === 1 ? items[0] : undefined;
const validNumber = (value: string) => /^-?\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value));
const money = (n: number) => (n / 100).toFixed(2);
const bold = (text: string) => "**" + text + "**";

// Only an unambiguous, published range can support a price comparison. Work
// in cents and keep the original row references for the decision receipt.
function range(f: Fact | undefined) {
	if (!f?.baseline || f.currency !== "CNY") return;
	const match = /^(\d+(?:\.\d{1,2})?)\s*[-–~]\s*(\d+(?:\.\d{1,2})?)\s*(?:元|人民币|CNY)(?:\/股)?$/.exec(f.inline);
	if (!match) return;
	const [low, high] = match.slice(1).map(n => Math.round(Number(n) * 100));
	if (low > 0 && low <= high && Number.isSafeInteger(high)) return { low, high, fact: f };
}

export function entrySupport(rows: Rows, plan: Plan, date: string, cutoff: string, question: string) {
	const code = plan.codes[0];
	const own = [...rows.values()].filter(r => r.code === code && r.source.codes.includes(code) && r.date && r.date <= date);
	const fact = (r: EvidenceRow | undefined, field: string) => {
		if (!r) return;
		const f = lookup({ row: r.id, field, code }, rows, plan, date);
		if (typeof f !== "string") return f;
	};
	const quote = unique(own.filter(r => r.source.tool === "tunmeng_market_quotes" && r.date === date &&
		(r.time?.match(/[ T](\d\d:\d\d(?::\d\d)?)/)?.[1] ?? "") <= cutoff));
	const price = fact(quote, "price");
	if (!quote || !price || price.currency !== "CNY" || !/^\d+(\.\d{1,2})?$/.test(quote.cells.price)) return;
	const now = Math.round(Number(quote.cells.price) * 100);
	if (now <= 0 || !Number.isSafeInteger(now)) return;
	const published = own.filter(r => r.source.tool === "tunmeng_research_read" && r.source.publication?.code === code &&
		r.source.publication.publishedOn <= date && r.source.publication.evidenceThrough === r.date);
	const scenario = (name: RegExp) => range(fact(unique(published.filter(r => name.test(r.cells["情景"] ?? ""))), "合理价值区间"));
	const base = scenario(/^(?:S2[\s：:]*)?基准增长$|^S2$/);
	const high = scenario(/^(?:S3[\s：:]*)?高增长$|^S3$/);
	const reasons: Part[] = [];
	const daily = /跌|回调|调整/.test(question) && validNumber(quote.cells.change_percent) && fact(quote, "change_percent");
	const drop = !!daily && Number(quote.cells.change_percent) < 0;
	const intro = daily ? "当日涨跌幅 " + bold(daily.inline) + "，" : "";
	if (base) {
		const facts = [price, base.fact, ...daily ? [daily] : []];
		const above = now > base.high, below = now < base.low;
		const anchor = above ? base.high : base.low;
		const delta = Math.abs(now - anchor);
		const distance = above || below ? "，比" + (above ? "上沿高" : "下沿低") + " " +
			bold(money(delta) + " 元") + "（" + (100 * delta / anchor).toFixed(1) + "%）" : "，现价在区间内";
		let text = intro + "报价 " + bold(price.inline) + "，基准增长估值区间为 " + bold(base.fact.inline) + distance + "。";
		if (above && high && now >= high.low) {
			facts.push(high.fact);
			text += "现价" + (now > high.high ? "还高于" : "落在") + "高增长情景区间 " + bold(high.fact.inline) +
				(now > high.high ? "的上沿。" : " 内，买入需要更强的业绩支撑。");
		}
		reasons.push(part("理由", text, ...facts));
	}
	const finance = own.filter(r => r.source.tool === "tunmeng_fundamentals" && r.source.view === "finance" &&
		r.currency === "CNY").sort((a, b) => b.date!.localeCompare(a.date!));
	const latest = finance.filter(r => r.date === finance[0].date);
	const number = (key: string) => fact(unique(latest.filter(r => validNumber(r.cells[key]))), key);
	const profit = number("NPParentCompanyYOY"), cash = number("NetOperateCashFlow");
	if (profit && cash) {
		const period = finance[0].date!.replace(/^(\d{4})-(03-31|06-30|09-30|12-31)$/, (_, y, end: string) =>
			y + " 年" + ({"03-31":"一季度", "06-30":"上半年", "09-30":"前三季度", "12-31":"全年"} as Record<string,string>)[end]);
		reasons.push(part("理由", period + "归母净利润同比变动 " + bold(profit.inline) +
			"，同期经营现金流净额为 " + bold(cash.inline) + (cash.inline.startsWith("-") ? "，需要关注回款。" : "。"), profit, cash));
	}
	// Keep the reporting windows as published. A later quarter must never
	// be presented as a condition that a preceding annual report can settle.
	const triggers = published.filter(r => r.cells["触发条件"] && !/…/.test(r.cells["触发条件"]) &&
		/营收|收入|毛利率|净利|现金流|订单|交付/.test(r.cells["触发条件"]));
	const signal = (kind: string) => fact(triggers.find(r => r.cells["类型"] === kind), "触发条件");
	const check = signal("验证"), warning = signal("预警") ?? signal("证伪");
	const step = check ? part("下一步", "重点核对以下增长条件，" + bold(check.inline) + "。" +
		(warning ? "若" + bold(warning.inline) + "，需要重新评估盈利预期。" : ""),
		check, ...warning ? [warning] : []) : briefNextStep(rows, plan, date);
	return { price, reasons, step, above: !!base && now > base.high, drop, supported: !!base && !!step.facts.length };
}

export type EntrySupport = ReturnType<typeof entrySupport>;

// Only an already verified price, range and watch condition permit a short
// submission. Recheck the references before this judgement can be saved.
export function entrySubmission(input: Reply, support: EntrySupport): Reply {
	if (!support?.supported || !input.stance || input.analysis?.length || input.facts?.length || input.timeline || input.gaps?.length) return input;
	const lead = support.drop ? "回调后" : "";
	const text = input.stance === "偏谨慎" ? lead + "先等业绩验证，暂不急于买入。" :
		input.stance === "偏中性" ? lead + "建议先观察，买入条件仍需验证。" :
		lead + "可以关注买入机会，先核对增长条件。";
	const evidence = support.reasons[0].facts.slice(0,2).map(f => ({row: f.key.slice(0, f.key.lastIndexOf(".")), field: f.field}));
	return { ...input, analysis: [{ section: "结论", text, evidence }] };
}

// The model owns the judgement. If it cannot give one, describe only what
// the verified comparison establishes and omit any directional signal.
export function assembleEntry(reply: VerifiedReply, support: EntrySupport, partial: boolean): VerifiedReply {
	if (!support?.supported) {
		if (!support)
			return { ...reply, stance: undefined, facts: [], analysis: reply.analysis.filter(p =>
				["下一步","风险"].includes(p.section) && !p.facts.some(f => f.source === "行情")),
				gaps: [...reply.gaps, "没有核实当日报价，暂时无法判断当前买入时机。"] };
		const analysis = reply.analysis.some(p => p.section === "理由") ? reply.analysis : [...reply.analysis, ...support.reasons];
		return { ...reply, stance: partial || !analysis.some(p => p.section === "理由") ? undefined : reply.stance, analysis };
	}
	const { price, reasons, step, above, drop } = support;
	const model = reply.analysis.find(p => p.section === "结论" && /等|买|介入|入场|入手|观望|追|参与|观察/.test(p.text));
	const conclusion = model ?? part("结论", above ?
		(drop ? "回调后仍高于基准估值上沿，买入前还需验证增长。" : "现价高于基准估值上沿，买入前还需验证增长。") :
		"仅凭估值还不能确认买入时机。", price);
	const cost = reply.analysis.find(p => p.section === "代价" && !p.facts.some(f => f.baseline) &&
		/错过|回撤|踏空|机会成本|买贵|多付|成本更高/.test(p.text)) ??
		part("代价", "等待可能错过业绩改善后的上涨。现在买入则要承担" +
			(above ? "增长不及预期时估值回落的风险。" : "盈利走弱带来的回撤风险。"), price);
	const risks = reply.analysis.filter(p => p.section === "风险").slice(0,1);
	return { ...reply, stance: model && !partial ? reply.stance : undefined, facts: [],
		analysis: [conclusion, ...reasons, ...risks, step, cost] };
}
