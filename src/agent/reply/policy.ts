import type { ConsultRequest } from "../extension.ts";
import type { Plan } from "../routes.ts";
import type { ReplyMode, ReplyProfile, ReplyTemplates } from "./templates.ts";
import { entryQuestion } from "../entry-intent.ts";

export const wantsChange = (q: string) =>
	/(?:上次|上轮|上回|之前|上一轮).{0,16}(?:判断|建议|改判|看法|有何变化|变化了吗|改变|有什么变化)|(?:为什么|为何)改判/.test(q);
export const historyQuery = (q: string) =>
	/^(?:请|帮我)?(?:查看|展开|调出|列出|显示|给我|给出)?(?:上次|上轮|上一轮|上条|刚才)(?:的)?(?:判断|回复|结论|分析|建议|概率|概率判断)?(?:的)?(?:全部|完整|原始)?(?:依据|证据|出处|数据来源)(?:明细|详情)?[。？?！!]*$/.test(
		q.replace(/\s/g, ""),
	);

function chooseMode(request: ConsultRequest, plan: Plan, fallback: "brief" | "deep"): ReplyMode {
	const text = (request.intake?.question || request.text).trim();
	const priorCodes = request.prior?.codes ?? [];
	const sameSubject = !request.intake && plan.codes.length > 0 && plan.codes.every((code) => priorCodes.includes(code));
	const concise = /简短|简要|一句话|只说|只讲|不用展开|不要展开|不要详细/.test(text);
	const deep =
		request.deep || (!concise && /详细|完整分析|深入分析|深度|全面分析|展开(?:说说|分析|讲讲)?[吧。？?]?$/.test(text));
	const followup =
		sameSubject &&
		(/^(?:那|再|如果|假如|要是|你?为啥|你?为什么|怎么理解|你说|刚才|上次|具体|可是|可我|但我)|呢[？?]?$/.test(text) ||
			/^(?:成本|仓位|持有期|打算拿|跌到多少|涨到多少|要等多久|什么时候再看|我(?:已|有|没|想|是|准备|打算|持|只|的))/.test(
				text,
			));
	if (sameSubject && historyQuery(text)) return "history";
	if (!deep && sameSubject && !plan.movement && !plan.compare) {
		if (wantsChange(text)) return "change";
		if (/概率|几成|可能性|多大把握|验证条件|怎样验证/.test(text)) return "followup";
	}
	if (plan.kind === "direct") {
		if (plan.movement) return "movement";
		if (plan.time === "historical_quote" || /查价|报价|现价多少|多少钱|最新行情/.test(text)) return "direct";
		return followup && !deep ? "followup" : "direct";
	}
	if (deep) return "deep";
	if (entryQuestion(text) && !plan.compare && plan.codes.length === 1) return "brief";
	if (followup) return "followup";
	return concise ? "brief" : fallback;
}

export function selectProfile(templates: ReplyTemplates, request: ConsultRequest, plan: Plan): ReplyProfile {
	const mode = chooseMode(request, plan, templates.default);
	const full =
		/(?:列出|展示|显示|给出|附上|查看|展开|所有|全部|完整)(?:全部|完整|所有|详细|原始)?(?:依据|数据来源|证据|出处)/.test(
			request.text,
		) && !/(?:不要|不用|无需|不必).{0,6}(?:依据|证据|来源|出处)/.test(request.text);
	return { mode, ...templates.profiles[mode], ...(full ? { evidenceDisplay: "full" as const } : {}) };
}
