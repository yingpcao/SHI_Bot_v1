import { Type, type Static } from "typebox";
import { reviewReplyNumbers } from "./numbers.ts";
import type { ToolEvidence } from "./evidence.ts";

const label = "基于当前证据的主观估计，未经统计校准";
export const compliance = "本分析基于公开市场数据与情景推演，属于投资咨询参考，不构成收益承诺或直接交易指令。数据可能延迟，以交易所官方披露为准。";
const brief = Type.String({ minLength: 1, maxLength: 180 });
export const submitSchema = Type.Object({
	answer: Type.String({ minLength: 1, maxLength: 12_000 }),
	clarify: Type.Optional(brief),
	probabilities: Type.Optional(Type.Array(Type.Object({
		kind: Type.Union([Type.Literal("事件发生"), Type.Literal("事件后上涨"), Type.Literal("买入盈利")]),
		object: brief,
		horizon: brief,
		lower: Type.Integer({ minimum: 0, maximum: 100, multipleOf: 5 }),
		upper: Type.Integer({ minimum: 0, maximum: 100, multipleOf: 5 }),
		support: brief,
		counter: brief,
	}, { additionalProperties: false }), { maxItems: 3 })),
}, { additionalProperties: false });

export function deliver(input: Static<typeof submitSchema>, options: {
	decision: boolean;
	deep: boolean;
	hindsight: boolean;
	evidence: readonly ToolEvidence[];
	basis: string;
	calculations: readonly { equation: string; value: string }[];
}) {
	const { decision, deep, hindsight, evidence, basis, calculations } = options;
	const answer = input.answer.trim();
	const clarify = input.clarify?.trim();
	if (!answer || answer.includes("\0")) throw new Error("请提交有效答复。");
	if ((answer.match(/[？?]/g) ?? []).length + (clarify ? 1 : 0) > 1 || (clarify && !/[？?]$/.test(clarify)))
		throw new Error("只保留一个完整的关键问题，放在 clarify 中。");
	if (/(?:已(?:替你|为你|帮你)?(?:下单|建档|盯盘|改监控|提交任务)|(?:帮你|为你|替你)(?:买入|卖出|下单|监控|盯盘|发预警)|(?:保证|稳赚)(?:盈利|收益|不亏)?)/.test(answer))
		throw new Error("移除操作回执、代办承诺及收益保证。");
	if (/加权(?:期望|收益|回报)|概率中点|期望收益\s*[=≈]/.test(answer))
		throw new Error("主观概率不得参与加权收益计算。");
	if (answer.split("\n").some(line => /(?:概率|胜率|把握度)/.test(line) && /\d\s*[%％]/.test(line))) {
		throw new Error("把数值概率移到 probabilities 字段，写明对象、期限、实查依据和反证。");
	}
	if (decision && !clarify && !["结论", ...(deep ? [] : ["等什么", "现价", "下一步"])].every(section => answer.includes(section)))
		throw new Error(deep ? "深度模板须先给出结论，再按需展开。" : "速览须包含结论、在等什么、现价与剧本、下一步。");
	if (decision && !clarify && !/[🟢🟡🔴]/u.test(answer)) throw new Error("请给出模板规定的判断标记。");
	if (answer.split("\n").some(line => /(?:支撑位|止损价|压力位).{0,14}\d/.test(line)) &&
		!evidence.some(item => item.tool === "tunmeng_market_history") &&
		!/(?:支撑位|止损价|压力位)/.test(basis))
		throw new Error("缺少连续行情或用户明确给出的价位依据；请写证据缺口。");
	if (/收盘价\s*[：:]?\s*(?:\*\*)?[¥￥$]?\d/.test(answer) &&
		!evidence.some(item => /(?:收盘价|已收盘|日K|不复权K线|[|]\s*close\s*[|])/i.test(item.text)))
		throw new Error("缺少已确认收盘的证据，请按实际快照口径交付。");
	const numberCheck = reviewReplyNumbers(answer, "", { equationsOnly: true });
	if (!numberCheck.valid || numberCheck.calculations > 0)
		throw new Error("新算指标须通过 tunmeng_calculate 复算，在正文引用它返回的 {{计算N}}，程序会展开等式。");
	const rendered = answer.replace(/\{\{计算(\d+)\}\}/g, (_match, index: string) => {
		const item = calculations[Number(index) - 1];
		if (!item) throw new Error("正文引用了尚未计算的等式。");
		return item.equation + " ≈ " + item.value;
	});
	const quotes = answer.replace(/\*\*/g, "").match(/(?:参考价|现价|最新价|成交价|收盘价|股息率(?:TTM)?)\s*[：:]?\s*(?:约\s*)?(?:RMB|CNY|HKD|USD|JPY|KRW|[¥￥$])?\s*[\d,.]+(?:\s*[%％])?/gi);
	const sources = evidence.map(item => item.text).join("\n");
	if (quotes?.some(quote => !reviewReplyNumbers(quote, sources, { supplied: basis }).valid))
		throw new Error("当前报价或股息率的数值未核验。请引用本轮工具来源或明确的用户试算假设。");
	const estimates = input.probabilities ?? [];
	if (estimates.length && (!decision || !answer.includes("{{概率}}"))) throw new Error("决策模板内用 {{概率}} 放置概率区间。");
	const probabilityText = estimates.map(estimate => {
		if (estimate.upper <= estimate.lower) throw new Error("概率须使用有效的粗粒度区间。");
		for (const quote of [estimate.support, estimate.counter]) {
			if (quote.trim().length < 5 || !evidence.some(item => item.text.includes(quote))) throw new Error("概率的依据和反证须逐字引用实查证据。");
		}
		if (estimate.support === estimate.counter) throw new Error("概率须分别提供支持证据和反证。");
		return `**${estimate.kind}**（${estimate.object}，观察期 ${estimate.horizon}）约 **${estimate.lower}%–${estimate.upper}%**（${label}）。支持“${estimate.support}”。反证“${estimate.counter}”。`;
	}).join("\n");
	return [
		hindsight ? "**含后见信息**" : "",
		rendered.replaceAll("{{概率}}", probabilityText || "证据不足，暂无法量化。"),
		clarify,
		decision ? compliance : "",
	].filter(Boolean).join("\n\n");
}
