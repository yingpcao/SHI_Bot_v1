import { Type } from "typebox";
import { today, isDate } from "../core/config.ts";
import type { ConsultRun } from "../core/consult-runs.ts";
import { createConsultationRecord, CONSULTATION_CONTEXT } from "./notes.ts";
import { calculateGroundedExpression } from "./numbers.ts";
import { WESTOCK_TOOLS, isAShareStock, normalizeCode } from "./market/tools.ts";
import { type Plan, movementKind, movementPlan, normalizePlan, planSchema, quickMovementPlan, readPlanEvidence, thesisCalls } from "./routes.ts";
import { compareMovement, comparisonTool, confirmBenchmarks } from "./movement.ts";
import { aligns, conflictingHistory, conflictsWithPrior, equity, isMarketOnly, lookupExplanation, marketFollowup, pendingFollowup, resolveSubject, subjectIntent, subjectTool, type Binding } from "./subject.ts";
import { businessComparison, compareBusinesses, sectorIntent, sectorProfile, sectorTool, supportsProfile } from "./sector.ts";
import { createMarketReader, extractSymbols, type ReadCall } from "./market/reader.ts";
import { deliver, submitSchema } from "./delivery.ts";
import { fallbackFacts, indexedEvidence, mergeVerified, structuredReplySchema, verifyReply,
	type EvidenceRow, type ReplyIssue, type VerifiedReply } from "./structured-reply.ts";
import { cashCheck, cashFollowup, cashIntent } from "./reply/cash-followup.ts";
import { thresholdFollowup, thresholdIntent, unrelatedChecks } from "./reply/threshold-followup.ts";
import { checkNewClaims, displayedEvents } from "./reply/events.ts";
import { subjectiveRating } from "./reply/meaning.ts";
import { briefEvidence, briefNextStep, entryQuestion, simpleEntry } from "./reply/brief.ts";
import { assembleEntry, entrySubmission, entrySupport, type EntrySupport } from "./reply/entry.ts";
import { focusedIncident, incidentReview } from "./reply/incident.ts";
import type { DecisionSnapshot } from "./notes.ts";
import { historyQuery, selectProfile, wantsChange } from "./reply/policy.ts";
import { loadReplyTemplates, type ReplyProfile } from "./reply/templates.ts";
import { decisionReferences, renderVerified } from "./reply/render.ts";
import { decisionTools, decisionDiff, decisionIndicators, earningsReview, diffSchema, scenarioReturn, scenarioSchema, thesisReview, thesisSchema, type DecisionContext } from "./decision.ts";
import { movementSummary, verifiedTimeline } from "./reply/movement.ts";
import type { PublishedBaselineReader, ToolEvidence } from "./evidence.ts";
import { INTAKE_TOPICS, type ConsultationIntake } from "./intake.ts";
import type { ExtensionFactory, PromptOptions } from "@earendil-works/pi-coding-agent";

export interface PriorTurn {
	codes: string[];
	user: string;
	answer: string;
	subjectName?: string;
	pendingSubject?: string;
}
export interface ConsultResult extends Pick<PriorTurn, "subjectName" | "pendingSubject"> {
	text: string;
	codes: string[];
	answered: boolean;
	partial?: boolean;
	commit(): void;
}
export interface ConsultRequest {
	text: string;
	scope: string;
	messageId?: string;
	time?: number;
	deep?: boolean;
	intake?: ConsultationIntake;
	images?: PromptOptions["images"];
	attachments?: { name: string; text: string }[];
	prior?: PriorTurn;
	noteDirectory?: string;
}
const noteText = Type.String({ minLength: 1, maxLength: 600 });
const notesSchema = Type.Object({
	action: Type.Union([Type.Literal("read"), Type.Literal("update")]),
	symbol: Type.String({ maxLength: 24 }),
	facts: Type.Optional(Type.Array(Type.Object({ key: Type.String({ maxLength: 64 }), quote: Type.String({ maxLength: 1200 }) }), { maxItems: 12 })),
	hypotheses: Type.Optional(Type.Array(Type.Object({
		text: noteText,
		supports: Type.Array(Type.Union([
			Type.Object({ kind: Type.Literal("user"), quote: noteText }),
			Type.Object({ kind: Type.Literal("tool"), tool: Type.String(), quote: noteText }),
		]), { minItems: 1, maxItems: 3 }),
	}), { maxItems: 3 })),
	replyTo: Type.Optional(Type.Object({ id: Type.String({ maxLength: 40 }), quote: noteText })),
	question: Type.Optional(noteText),
	reply: Type.Optional(Type.String({ maxLength: 6000 })),
	resetQuote: Type.Optional(noteText),
}, { additionalProperties: false });

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: {}, isError });
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const consultationTools = {
	...decisionTools,
	subject: subjectTool,
	sector: sectorTool,
	plan: "tunmeng_plan",
	compare: comparisonTool,
	notes: "tunmeng_consultation_notes",
	calculate: "tunmeng_calculate",
	submit: "tunmeng_submit",
} as const;
export const SHI_TOOL_NAMES = [...WESTOCK_TOOLS.map(tool => tool.name), ...Object.values(consultationTools)];
export const unavailable = "本次未能完成咨询。请稍后重试，或用标的代码和具体问题缩小查询范围。";
const submissionSchema = Type.Object({
	answer: Type.Optional(Type.String({ minLength: 1, maxLength: 12_000, description: "只用于没有行情证据的常识、解释或原文改写。" })),
	structured: Type.Optional(structuredReplySchema),
	clarify: submitSchema.properties.clarify,
}, { additionalProperties: false });
const issueHelp: Record<ReplyIssue["code"], string> = {
	metric_mismatch: "数值和前面的说法不符。低点用 low，高点用 high，最新价用 price，涨跌幅用 change_percent 或 minute_pct。资金方向用 {{指标1}} 自动生成。",
	tradeoff_mismatch: "持有或买入承担回撤、资金占用，等待或卖出才会错过上涨。用一句话写清谁承担什么代价。",
	probability_basis: "正文不得填写概率或高低评级。只说明核验条件与资料限制，方向由核验程序生成。",
	stale_event: "已有、过旧或时间不明的报道不能证明当前状况。省略旧消息，或用对应的 {{日期1}} 标明是历史背景及待核实之处。",
	period_basis: "财务报告期和核验窗口不符。只列后续要核实的经营变化，不得宣称已达标或风险解除。",
	threshold_basis: "未触发预警或证伪条件不能验证增长。写明仍需独立验证的经营条件。",
	valuation_basis: "行业倍数仅供同口径对比，不能作为买入线。改写为关注利润能否持续兑现。",
	price_basis: "单日或区间极值不能直接充当交易线。移除该操作价位，改用经营变化或可核验的趋势条件。",
	profit_basis: "绝对金额只能比较规模。核对同一财期、指标和币种，比较盈利能力请引用双方同口径的净利率或回报率。",
	invalid_reply: "请提交有效答复。有市场证据时使用 structured。",
	row_unknown: "引用工具表格中实际存在的行。",
	field_missing: "选择该行真实存在且有值的字段。",
	scope_mismatch: "核对证券代码和查询范围。",
	date_mismatch: "引用符合本轮时间要求的来源行。",
	movement_basis: "分时对照用同分钟个股和基准的 minute_pct。日线用同日同字段。没有分时就不写盘中顺序。晚发报道只能在风险中排除，不得归因。盘面解读省略交易建议和估值。",
	currency_mismatch: "沿用来源币种，或省略由程序显示。",
	text_unverified: "分析里用 {{1}}、{{指标1}} 或 {{日期1}} 引用同段 evidence，禁止手写数字。缺口只用纯文字。",
	inline_reference: "检查同一条 analysis 的 evidence 序号，从 1 开始。仅用 {{1}}、{{指标1}}、{{日期1}}、有钟点的 {{时刻1}} 或本轮 {{计算1}}。计算输入须来自本条引用或用户题设。",
	comparison_basis: "比较现价和情景区间时，此条 evidence 须包含同一证券的本轮 price，核对高低方向和上下沿。缺少报价则只讨论情景条件。",
	unsupported_cause: "同期涨跌不能证明主因，同比高增不能证明低基数。只写已核实的变化，未核实的原因标为可能解释。",
	empty_reply: "请引用至少一个可以核实的事实。",
	need_plan: "须先核定咨询范围或发出一个明确的澄清问题。",
	clarification: "保留一个完整关键问题，并与已记下的问题保持一致。",
};

export function createShiExtension(request: ConsultRequest, baseline?: PublishedBaselineReader, audit?: ConsultRun | null) {
	request = marketFollowup(request);
	const templates = loadReplyTemplates();
	let profile: ReplyProfile | undefined;
	let entryBrief = false;
	let support: EntrySupport;
	const instant = new Date(Number.isFinite(request.time) ? request.time! : Date.now());
	const date = today(instant);
	const cutoff = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
	const cutoffSeconds = cutoff + ":" + String(instant.getUTCSeconds()).padStart(2, "0");
	const intent = subjectIntent(request);
	const suspectPrior = conflictingHistory(request.prior);
	const explanation = lookupExplanation(request);
	let pendingSubject = explanation ? request.prior?.pendingSubject ??
		(request.prior && !request.prior.codes.length && /^本轮未能唯一核对/.test(request.prior.answer) ? request.prior.user : undefined)
		: pendingFollowup(request, intent);
	const ambiguousFollowup = !intent.explicit && (request.prior?.codes.length ?? 0) > 1 &&
		/^(?:它|这家|这只|该股|该公司|查看上次)/.test(request.text.trim());
	const known = new Set([...extractSymbols(request.text), ...intent.inherited]);
	let binding: Binding | undefined;
	let resolution: Promise<Binding> | undefined;
	const notes = createConsultationRecord({ ...request, message: request.text, directory: request.noteDirectory });
	const question = request.intake?.question || request.text;
	const sectorRequest = sectorIntent(question, intent.inherited.length && !suspectPrior ? request.prior?.user : undefined);
	let sectorTask: ReturnType<typeof sectorProfile> | undefined;
	let sector: VerifiedReply | undefined;
	const historyOnly = historyQuery(question);
	let cash:DecisionSnapshot["cash"];
	let cashReview: DecisionSnapshot["cashReview"];
	let probabilitySnapshot=false;
	let singleReview=false;
	let incident: ReturnType<typeof incidentReview>;
	const priorCode = !suspectPrior && !intent.explicit && request.prior?.codes.length === 1 ? request.prior.codes[0] : undefined;
	const calculations: { equation: string; value: string }[] = [];
	const baselineEvidence: ToolEvidence[] = [];
	const comparisonEvidence: ToolEvidence[] = [];
	let plan: Plan | undefined;
	let answer = explanation || (pendingSubject ? request.prior!.answer :
		!request.intake && isMarketOnly(request.text) ? "你想查询这个市场的哪只股票？请提供公司简称或证券代码。" :
		ambiguousFollowup ? "上轮涉及多只股票，这次想了解哪一只？" :
		suspectPrior && (intent.inherited.length || historyOnly && !intent.explicit)
			? "上轮问题和回复中的股票不一致，已停止沿用。请确认本次要查询的证券代码好吗？" : "");
	let partial = false;
	let accepted: VerifiedReply | undefined;
	let timeline: VerifiedReply | undefined;
	let scenario: VerifiedReply["analysis"][number] | undefined;
	const reviews = new Map<string,VerifiedReply["analysis"]>();
	let difference: { part: ReturnType<typeof decisionDiff>; stance?: string } | undefined;
	let delivered: VerifiedReply | undefined;
	if (historyOnly && priorCode && !request.intake && !request.attachments?.length && !request.images?.length) {
		const record=notes.read(priorCode);
		const probability=/概率/.test(question);
		const previous = [record.decision,...(record.history??[])].find(d=>d && (!probability || d.probability) &&
			d.code===priorCode && d.date<=date && (!d.at || Date.parse(d.at)<=instant.getTime()));
		const heading=templates.profiles.history.headings[probability?"概率":"决策"] || (probability?"上次概率判断依据":"上次完整决策依据");
		audit?.record({event:"reply_profile",kind:"direct",mode:"history"});
		answer = previous && previous.date <= date && previous.code === priorCode ?
			"**"+heading+"** · " + previous.code + " · " + previous.date +
			(previous.at ? " "+ new Date(previous.at).toLocaleTimeString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false}) : "")+
			"（历史记录，不代表当前行情）\n\n"+previous.conclusion+
			(previous.assessment ? "\n\n" + previous.assessment : "") + "\n\n"+
			previous.references.replace(/^\*\*已核实资料 · WeStock\*\*$/gim, "**已核实资料**") +
			(!probability && record.history?.some(d=>d.probability) ? "\n\n可继续问「查看上次概率依据」。":"") :
			probability?"当前会话没有该标的可回看的概率判断。":"当前会话没有该标的可回看的完整决策依据。";
	}
	let repairing = false;
	let submitted = false;
	let sawStructured = false;
	const rows = new Map<string, EvidenceRow>();
	let evidenceCount = 0;
	let planning = false;
	let unboundAttempts = 0;
	let expectedQuestion: string | undefined;
	const rawHistory = /(?:回到|站在|截至|按).{0,20}(?:当时|那时|当天).{0,14}(?:判断|能知道|信息|证据)/.test(request.text);
	const hindsightRequested = /事后|后见|回头看|回看后来/.test(request.text) &&
		!/(?:不|勿|禁止|拒绝).{0,10}(?:事后|后见|事后信息)/.test(request.text);
	const searchRequired = "请先明确标的和基准：未知代码先通过 tunmeng_market_search 核对。";
	const currentEvidence = () => [...market.evidence.filter(item => item.usable), ...baselineEvidence, ...comparisonEvidence];
	function subjectAudit(stage: "resolve" | "plan" | "submit" | "finish", ok: boolean) {
		audit?.record({event: "subject_check", source: binding?.source ?? "open", stage, count: binding?.codes.length ?? 0, accepted: ok});
	}
	function resolve(signal?: AbortSignal) {
		return resolution ??= resolveSubject(intent, market, signal).then(value => {
			binding = value;
			if (value.notice && !suspectPrior && request.prior?.codes.length === 1 &&
				request.prior.codes[0] === value.codes[0] && request.prior.subjectName === value.names[0]) value.notice = undefined;
			for (const code of value.codes) known.add(code);
			subjectAudit("resolve", !value.clarify);
			if (value.clarify) {
				answer = value.clarify;
				if (!intent.compare && intent.names.length === 1) pendingSubject = request.text;
			}
			return value;
		});
	}
	function priorContext() {
		const prior = request.prior;
		if (!prior || suspectPrior || binding?.clarify || request.intake) return;
		if (intent.explicit && !intent.compare && prior.user.trim() === question.trim() &&
			binding?.codes.length === 1 && entryQuestion(question)) return;
		if (binding?.codes.length) return prior.codes.length && prior.codes.every(c => binding!.codes.includes(c)) ? prior : undefined;
		return !intent.explicit ? prior : undefined;
	}
	const safePlan = () => !binding || !!plan && aligns(binding, plan);

	function checkCall({ tool, params }: ReadCall): string | undefined {
		if (answer) return "本轮已提交答复。";
		if (repairing) return "补修只使用本轮已取得的资料。";
		if (tool === "tunmeng_market_search") return;
		if (!plan) return "请先调用 tunmeng_plan 确定场景和时间口径。";
		if (plan.time === "frozen" || rawHistory && !hindsightRequested) return "当前独立模式无已校验冻结证据，不开放实时工具补填。";
		if (plan.time === "historical_quote") {
			const correctDay = params.date === plan.date;
			if (!correctDay || !(tool === "tunmeng_market_quotes" || tool === "tunmeng_events_risk" && params.view === "trade_calendar"))
				return "此轮锁定为指定交易日的报价或交易日历。";
		}
		const supplied = Array.isArray(params.codes) ? params.codes : params.code ? [params.code] : [];
		const authorized = new Set([...known, ...market.evidence.filter(item => item.usable).flatMap(item => extractSymbols(item.text))]);
		try {
			if (binding?.codes.length && supplied.some(code => typeof code === "string" &&
				equity(normalizeCode(code)) && !binding!.codes.includes(normalizeCode(code))))
				return "查询对象与本轮核定股票不一致，不能引用其他股票。";
			if (supplied.some(code => typeof code !== "string" || !authorized.has(normalizeCode(code)))) return searchRequired;
			if(singleReview && supplied.some(code=>typeof code==="string" && !plan!.codes.includes(normalizeCode(code))))
				return "本次单股复核只能引用核定的股票。不能以其他上市地、板块或指数替代，不要补查它们，请提交本股结论。";
		} catch { return searchRequired; }
	}
	function indexSource(source: EvidenceRow["source"]) {
		if (source.tool === "tunmeng_market_search") return source.text;
		const indexed = indexedEvidence(source, "E" + ++evidenceCount);
		for (const row of indexed.rows) {
			if (binding?.codes.length === 1 && binding.names.length === 1 && binding.codes[0] === row.code &&
				(source.tool === "tunmeng_market_quotes" || source.tool === "tunmeng_fundamentals" && source.view === "profile") &&
				row.cells.name && row.cells.name !== binding.names[0]) {
				subjectAudit("plan", false);
				continue;
			}
			rows.set(row.id, row);
		}
		return indexed.text;
	}
	const market = createMarketReader(checkCall, audit, indexSource,
		request.messageId && request.scope && !rawHistory ? JSON.stringify([request.scope, date]) : undefined);
	async function profileSector(candidate: Plan, signal?: AbortSignal) {
		if (!sectorRequest || rawHistory || candidate.movement || candidate.time !== "current") return;
		sectorTask ??= sectorProfile(sectorRequest, candidate, market, rows, date, signal);
		sector = await sectorTask;
		return sector;
	}
	function sectorGuide() {
		return sector ? ["【已自动加入主营、行业或概念核验】无需复述，继续回答其他问题。",
			...sector.analysis.map(p => p.text), ...sector.gaps].join("\n") : "";
	}
	let comparison: Promise<string> | undefined;
	function compare(candidate: Plan, signal?: AbortSignal) {
		return comparison ??= compareMovement(candidate, date, cutoff, market, rows, (text, codes) => {
			comparisonEvidence.push({ tool: comparisonTool, text });
			return indexSource({ tool: comparisonTool, codes, text, period: "m1" });
		}, signal);
	}

	function indexBaseline(item: NonNullable<Awaited<ReturnType<PublishedBaselineReader["readPublished"]>>>, expected:string) {
		if(item.code!==expected || !item.version.trim() || !item.shareableSummary.trim() ||
			!isDate(item.publishedOn)||!isDate(item.evidenceThrough)||item.publishedOn>date||item.evidenceThrough>item.publishedOn) return;
		const {code,version,publishedOn,evidenceThrough,rules}=item;
		const indexed=indexedEvidence({tool:"tunmeng_research_read",codes:[code],text:item.shareableSummary.slice(0,6000),
			publication:{code,version,publishedOn,evidenceThrough,rules}},"B"+(baselineEvidence.length+1));
		for(const row of indexed.rows) rows.set(row.id,row);
		baselineEvidence.push({tool:"published_baseline",text:"屯蒙已发布内部基线｜"+code+"｜版本 "+version+"｜发布于 "+publishedOn+"｜证据截止 "+evidenceThrough+"\n"+indexed.text});
	}

	async function planBaseline(candidate: Plan, signal?: AbortSignal) {
		if (candidate.kind !== "decision" || candidate.time === "historical_quote" || candidate.time === "frozen") return "";
		if (!baseline) return "独立模式未接入已发布屯蒙基线。";
		const timeout = AbortSignal.timeout(10_000);
		const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const responses = await Promise.allSettled(candidate.codes.map(code => baseline.readPublished(code, date, limit)));
		for (const [index, response] of responses.entries()) {
			if (response.status === "fulfilled" && response.value) indexBaseline(response.value, candidate.codes[index]);
		}
		return baselineEvidence.map(item => item.text).join("\n\n") || "本轮标的无可核验的已发布基线。";
	}

	async function tryFollowup(signal:AbortSignal) {
		if (answer || plan || signal.aborted) return;
		const checked = await resolve(signal);
		const simple = !answer && !signal.aborted && !request.deep && !request.intake &&
			!request.images?.length && !request.attachments?.length && !rawHistory;
		const quick = simple && !intent.compare && checked.codes.length === 1 &&
			quickMovementPlan(checked.codes[0], checked.names[0], question, date);
		if (quick) {
			const prior = priorContext();
			if (prior?.codes.length === 1 && prior.codes[0] === checked.codes[0] && prior.answer.includes(date) &&
				quickMovementPlan(checked.codes[0], prior.subjectName, prior.user, date)) quick.expandMovement = true;
			plan = quick;
			subjectAudit("plan", true);
			profile = selectProfile(templates, { ...request, prior: undefined }, plan);
			audit?.record({ event: "reply_profile", kind: plan.kind, mode: profile.mode, horizon: plan.movement });
			await compare(plan, signal);
			if (signal.aborted) return;
			delivered = movementSummary(plan, rows, date, question, cutoffSeconds)!;
			partial = !!delivered.gaps.length;
			answer = renderVerified(delivered, plan, partial, { profile });
			audit?.record({ event: "reply_check", accepted: !partial, dropped: 0, codes: [] });
			return;
		}
		const pair = checked.source === "comparison" && checked.codes.length === 2 && checked.codes.every(isAShareStock) &&
			businessComparison(question, intent.inherited.length ? priorContext()?.user ?? "" : "");
		if (simple && (pair || sectorRequest?.simple &&
			checked.codes.length === 1 && supportsProfile(checked.codes[0], sectorRequest))) {
			plan = { kind: "direct", time: "current", codes: [...checked.codes], scenes: [] };
			profile = selectProfile(templates, { ...request, prior: undefined }, plan);
			audit?.record({event:"reply_profile", kind:"direct", mode:"direct"});
			const report = pair ? await compareBusinesses(plan, market, rows, date, signal) : await profileSector(plan, signal);
			if (report && !signal.aborted) {
				delivered = report;
				partial = !!report.gaps.length;
				answer = renderVerified(report, plan, partial, { profile });
				audit?.record({event:"reply_check",accepted:!partial,dropped:0,codes:[]});
			}
			return;
		}
		if(answer || plan || !baseline || !priorCode || request.deep || request.intake || request.images?.length ||
			request.attachments?.length || signal.aborted || rawHistory) return;
		const {decision:previous, shown = []}=notes.read(priorCode);
		if(previous && (previous.code!==priorCode || previous.date>date || previous.at && Date.parse(previous.at)>instant.getTime())) return;
		const target = thresholdIntent(question, request.prior?.user + " " + request.prior?.answer);
		const mode=target ? "followup" : cashIntent(question,previous);
		if(!mode) return;
		const item=await baseline.readPublished(priorCode,date,signal).catch(()=>undefined);
		if(!item||signal.aborted) return;
		indexBaseline(item,priorCode);
		const check = cashCheck(rows, priorCode);
		const missing = (target || mode === "change" && previous?.cashReview) &&
			item.shareableSummary.length <= 6000 && unrelatedChecks(rows, priorCode);
		if (!missing && (!check || target?.incident || mode === "change" && !previous?.cash)) {
			rows.clear(); baselineEvidence.length=0; return;
		}
		const codes=[priorCode];
		plan={kind:"decision",time:"current",codes,scenes:["valuation"]};
		profile=selectProfile(templates,request,plan);
		audit?.record({event:"reply_profile",kind:"decision",mode});
		await market.batch(missing ? [
			{tool:"tunmeng_fundamentals",params:{codes,view:"finance",fields:"core",limit:1}},
			{tool:"tunmeng_events_risk",params:{codes,view:"notice_list"}},
		] : [
			{tool:"tunmeng_market_quotes",params:{codes}},
			{tool:"tunmeng_fundamentals",params:{codes,view:"finance",statement:"cashflow",fields:"core",limit:12}},
			{tool:"tunmeng_events_risk",params:{codes,view:"notice_list"}},
		],signal);
		if(signal.aborted) return;
		const generated = missing ?
			thresholdFollowup(context(), missing, target?.incident ?? previous?.cashReview?.incident ?? false, mode, shown, instant.getTime()) :
			cashFollowup(context(), check!, mode, shown, instant.getTime());
		if(!generated) { plan=undefined; rows.clear();baselineEvidence.length=0;return; }
		if ("condition" in generated.snapshot) cashReview = generated.snapshot;
		else cash=generated.snapshot;
		probabilitySnapshot=mode==="followup";
		partial=generated.partial;
		delivered=generated.reply;
		answer=renderVerified(delivered,plan,partial,{profile});
		audit?.record({event:"reply_check",accepted:!partial,dropped:0,codes:[]});
	}

	function reject(issues: ReplyIssue[]) {
		audit?.record({ event: "reply_check", accepted: false, dropped: issues.length, codes: [...new Set(issues.map(issue => issue.code))] });
		return result(JSON.stringify(issues.map(issue => ({ ...issue, hint: issueHelp[issue.code] }))) +
			"\n仅有一次补修。重交需要修正的字段，已核实字段会保留，无依据的字段可以省略。", true);
	}

	function context(): DecisionContext {
		if (answer || repairing || !plan || plan.time !== "current" || plan.kind !== "decision" || plan.codes.length !== 1)
			throw new Error("本工具仅用于已核定的当前单股决策，补修及交付后不可调用。");
		const code = plan.codes[0];
		return { code, date, question, rows, plan, previous: notes.read(code).decision };
	}
	function prepareDifference() {
		const ctx = context();
		const part = decisionDiff(ctx);
		difference = { part, stance: ctx.previous?.stance };
		return [part];
	}
	function prepare(action: () => VerifiedReply["analysis"]) {
		try {
			const parts = action();
			return result("以下内容将自动加入本轮答复。请另交带证据的结论和理由，不要重复这些段落。\n" + parts.map(p => p.text).join("\n"));
		} catch (error) { return result(errorText(error), true); }
	}
	const factory: ExtensionFactory = pi => {
		pi.registerTool({
			name: sectorTool, label: "核对主营、行业热度和概念归属", parameters: Type.Object({}, { additionalProperties: false }),
			description: "核对单只 A 股或港股的主营与所属行业。行业行情和指定概念归属仅支持 A 股。仅在计划后使用，自动并入答复。",
			executionMode: "sequential",
			async execute(_id, _params, signal) {
				if (answer || repairing || planning || !plan || !await profileSector(plan, signal))
					return result("仅用于已核定的当前单股行业问题。", true);
				return result(sectorGuide());
			},
		});
		pi.registerTool({
			name: subjectTool, label: "核对本轮标的", parameters: Type.Object({}, { additionalProperties: false }),
			description: "只读复用本轮用户原文核对的标的。已有核定结果时无需调用。不能自行替换主标的。",
			executionMode: "sequential",
			async execute(_id, _params, signal) {
				const checked = await resolve(signal);
				return result(JSON.stringify(checked), !!checked.clarify);
			},
		});
		pi.registerTool({
			name: decisionTools.scenario, label: "核算情景差幅与持有收益", parameters: scenarioSchema, executionMode: "sequential",
			description: "当前单股决策。空对象按最新报价和基线各情景复算，可选 priceRow 和 scenarioRows 行号。期末价、期限、分红及费用只取用户题设。自动展示。",
			async execute(_id, params) {
				return prepare(() => [scenario = scenarioReturn(context(), params)]);
			},
		});
		pi.registerTool({
			name: decisionTools.thesis, label: "复核投资假设和兑现预案", parameters: thesisSchema, executionMode: "sequential",
			description: "当前单股决策。用同股支持、反向证据和核验节点复核一项经营假设。check 引用触发条件、成立条件或预约披露日。附兑现、延后、落空的应对。自动展示。",
			async execute(_id, params) {
				if (incident) return result("本轮事故风险与核验条件已预填，直接提交结论即可。");
				return prepare(() => {
					const parts=thesisReview(context(),params);
					const key=params.check.row.trim()+"."+params.check.field.trim();
					reviews.set(key,parts);
					return parts;
				});
			},
		});
		pi.registerTool({
			name: decisionTools.diff, label: "对照上次完整决策", parameters: diffSchema, executionMode: "sequential",
			description: "仅在用户明确要求比较上次判断时核对本会话同股上次完整决策与本轮报价。普通速览跳过。",
			async execute() {
				if (incident) return result("本题没有要求比较上次判断，直接提交事故影响结论。");
				if (profile?.mode === "brief" && !wantsChange(question)) return result("本轮只需回答当前问题，直接提交本轮结论。");
				return prepare(prepareDifference);
			},
		});
		for (const { name, label, description, parameters, prepareArguments } of WESTOCK_TOOLS) {
			pi.registerTool({
				name, label, description, parameters, prepareArguments,
				execute(_id, params, signal) { return market.read(name, params, signal); },
			});
		}
		pi.registerTool({
			name: consultationTools.plan, label: "核定咨询场景并并行取证",
			description: "每轮核定场景、已验证标的与时间口径，程序按场景读取必要证据。direct 为查价、查数据、解释或单纯重述，decision 为操作决策。窗口使用北京时间自然日。未知标的先搜索。",
			parameters: planSchema,
			executionMode: "sequential",
			async execute(_id, params, signal) {
				if (repairing) return result("补修只使用本轮的查询计划。", true);
				if (plan || planning) return result("本轮已有场景计划，可以使用已有证据或补查。", true);
				planning = true;
				try {
					const checked = await resolve(signal);
					if (checked.clarify || answer) return result(checked.clarify || "本轮已完成。", true);
					const topic = request.intake && INTAKE_TOPICS[request.intake.topic];
					let selected: Plan = topic ? params : movementPlan(params, request.text, date);
					if (topic && topic.scene !== "quote" && (params.time === "current" || params.time === "hindsight")) {
						if ("movement" in topic) {
							selected = params.time === "current" ? movementPlan(params, request.intake?.question ?? "", date, topic.movement)
								: { ...params, kind: "direct", scenes: ["drawdown"] };
						} else if ("analysis" in topic && (!request.intake?.question || params.kind === "decision")) {
							const scenes = new Set(params.scenes);
							scenes.add(topic.scene);
							scenes.add("valuation");
							selected = { ...params, kind: "decision", scenes: [...scenes] };
						} else if (params.kind === "decision" && !params.scenes.length) {
							selected = { ...params, scenes: [topic.scene] };
						}
					}
					const wantsComparison = wantsChange(question);
					const wantsScenario = /情景收益|情景测算|情景.*(?:收益|差幅)|试算.*收益|期末价|估值差幅|持有收益/.test(question);
					const wantsReview = /投资假设|投资逻辑|持有逻辑|兑现预案|兑现.{0,10}延后|证伪条件|经营假设/.test(question);
					if ((wantsComparison || wantsScenario || wantsReview) && selected.time === "current" && selected.codes.length === 1 && !selected.movement)
						selected = { ...selected, kind: "decision", scenes: selected.scenes.length ? selected.scenes : ["valuation"] };
					const candidate = normalizePlan(selected, date);
					// Optional model-proposed benchmarks from a previous movement question
					// must not expand a plain entry follow-up into a full market review.
					if (!topic && !request.deep && !request.attachments?.length && !request.images?.length &&
						!intent.compare && !sectorRequest && checked.codes.length === 1 && candidate.codes.length === 1 &&
						checked.codes[0] === candidate.codes[0] && !candidate.window && candidate.time === "current" &&
						isAShareStock(candidate.codes[0]) && !candidate.benchmarks?.some(equity) &&
						!extractSymbols(question).some(c => c !== checked.codes[0]) && entryQuestion(question)) {
						candidate.kind = "decision";
						candidate.scenes = ["valuation", "timing"];
						candidate.benchmarks = [];
						delete candidate.movement;
						delete candidate.compare;
					}
					if (!aligns(checked, candidate) || !checked.codes.length && candidate.codes.some(code =>
						equity(code) && request.prior?.codes.includes(code) && !known.has(code))) {
						subjectAudit("plan", false);
						if (!checked.codes.length) {
							if (++unboundAttempts >= 2) answer = "还不能确认本次要查询哪只股票，请补充公司简称或带市场的证券代码。";
							return result(answer || "本轮没有确认沿用上一只股票，请核对用户本次点名的标的或澄清。", true);
						}
						return result("本轮主标的与计划不符，未取证。请按核定代码 " + checked.codes.join("、") + " 重交计划，勿使用其他股票。", true);
					}
					if (checked.source === "comparison") {
						candidate.codes = [...checked.codes];
						candidate.benchmarks = candidate.benchmarks?.filter(c => !checked.codes.includes(c));
					}
					const eventFocus = focusedIncident(candidate, question) &&
						(!wantsReview || /盈利|现金流/.test(question)) && !request.images?.length && !request.attachments?.length &&
						!extractSymbols(question).some(code => candidate.benchmarks?.includes(code));
					// Do not inherit optional, model-proposed peers for an operational risk question.
					if (eventFocus) candidate.benchmarks = [];
					const thesisOnly = wantsReview && candidate.kind === "decision" && candidate.time === "current" &&
						candidate.codes.length === 1 && !candidate.movement && !candidate.compare &&
						!/行业|同业|相对估值|大盘|机构|板块|对比|对标|比较|同行|指数|沪深|上证|深证|港股|H股|分红|走势|盘面|技术面|回撤|资金流向|近期涨跌|日历|交易日|具体日期|\d{4}-\d{2}-\d{2}/i.test(question);
					// A previous movement question may have supplied optional benchmarks.
					// Keep explicitly requested peers, without importing them into an unrelated review.
					if (thesisOnly && candidate.benchmarks?.length && /现金流|回款/.test(question) &&
						!extractSymbols(question).some(code=>candidate.benchmarks!.includes(code))) candidate.benchmarks=[];
					if (candidate.time === "hindsight" && !hindsightRequested) throw new Error("只有用户明确要求事后回看时可添加后见信息。");
					if (rawHistory && !hindsightRequested && candidate.time !== "frozen") throw new Error("该请求要求使用当时已冻结的证据。请选择 frozen。");
					const searched = market.evidence.filter(item => item.usable && item.tool === "tunmeng_market_search")
						.flatMap(item => extractSymbols(item.text));
					const unknown = (code: string) => !known.has(code) && !searched.includes(code);
					if (candidate.codes.some(unknown)) throw new Error(searchRequired);
					const unverified = (candidate.benchmarks ?? []).filter(unknown);
					if (unverified.length && (!candidate.movement && !candidate.compare ||
						!(await confirmBenchmarks(unverified, market, signal)).every(Boolean))) throw new Error(searchRequired);
					const codes = [...candidate.codes, ...(candidate.benchmarks ?? [])];
					for (const code of codes) known.add(code);
					subjectAudit("plan", true);
					plan = candidate;
					profile = selectProfile(templates, { ...request, prior: priorContext() }, plan);
					audit?.record({ event: "reply_profile", kind: plan.kind, mode: profile.mode, horizon: plan.movement ?? plan.compare });
					if (candidate.time === "frozen") {
						answer = `当前独立模式没有可核验的 ${candidate.date} 冻结证据。本次无法按当日可知信息完成判断。`;
						return result("已记录历史冻结证据不足的答复。结束本轮。");
					}
					await profileSector(candidate, signal);
					// 只有聚焦经营假设的复核需要根据报告里的触发条件选择查询组合。
					const reports = planBaseline(candidate, signal);
					const focused = !eventFocus && thesisOnly && !candidate.benchmarks?.length && (await reports).includes("触发条件");
					const brief = entryBrief = profile.mode === "brief" && profile.evidenceDisplay === "inline" && !request.intake &&
						!request.images?.length && !request.attachments?.length && !sectorRequest && simpleEntry(question, candidate);
					let [baselineStatus, evidence] = await Promise.all([reports,
						eventFocus ? market.batch(thesisCalls(candidate.codes), signal) :
						candidate.movement || candidate.compare ? compare(candidate, signal) :
						focused ? market.batch(thesisCalls(candidate.codes), signal) : readPlanEvidence(candidate, date, market, signal, brief,
							brief && baseline ? async primary => {
								await reports;
								if (!baselineEvidence.length) return false;
								await primary;
								// The per-turn reader retries only transient failures, once.
								for (const view of ["finance", "quote"]) {
									const tool = view === "finance" ? "tunmeng_fundamentals" : "tunmeng_market_quotes";
									if (!market.evidence.some(r => r.tool === tool && r.issue?.nextAction === "retry_once")) continue;
									await market.read(tool, view === "finance" ? { codes: candidate.codes, view, fields: "core", limit: 1 } :
										{ codes: candidate.codes }, signal);
								}
								support = entrySupport(rows, candidate, date, cutoffSeconds, question);
								return !!support?.supported;
							} : undefined),
					]);
					if (brief) {
						support ??= entrySupport(rows, candidate, date, cutoffSeconds, question);
						const originalChars = evidence.length;
						evidence = briefEvidence(rows, candidate, date);
						audit?.record({ event: "brief_evidence", originalChars, shownChars: evidence.length });
						if (support?.supported) {
							return result(["【A · 买入速览，程序已核实并绑定证据】只需判断买入时机的态度。程序负责正文、引用、观察条件和代价。",
								...support.reasons.map(r => r.text), support.step.text,
								evidence, '只调用 tunmeng_submit 一次，参数格式 {"structured":{"stance":"偏中性"}}。根据本轮证据选择偏谨慎、偏中性或偏积极。省略其他字段。'].join("\n"));
						}
					}
					if (eventFocus) {
						incident = incidentReview(context(), wantsReview || profile.mode === "deep", instant.getTime());
						if (!incident && candidate.compare) evidence += "\n" + await compare(candidate, signal);
					}
					timeline = candidate.compare || candidate.movement && movementKind(candidate, question) === "D2"
						? verifiedTimeline(candidate, rows, date, question, cutoff) : undefined;
					const preset = timeline && [candidate.compare ?
						"【已核验盘面摘要】自动附上分时走势。只提交投资结论和依据，不重复盘面。比较估值必须同时引用 price 和合理价值区间。年报、三季报用文字，禁止手填年份。现金流和净利润可能在不同的行，按列名逐一选行。" :
						"【已核验时间线】本次优先直接提交 {\"structured\":{\"timeline\":true}}。程序已核验以下正文。只在用户另问且有新证据时补充，避免复述。",
						...timeline.analysis.map(a => a.text), "【时间线结束】"].join("\n");
					const prepared: string[] = [];
					if (brief) prepared.push("此题只问买入时机。直接调用 tunmeng_submit。只交结论、理由、下一步、代价各一条，各一两句。结论只给建议和最简理由。比较现价与情景区间时，理由同句展示 price 和合理价值区间的引用值，程序核对价差。下一步优先用财报经营变化，行业市盈率不能作为入场线。每条至多两项 evidence，长段成立条件只作依据，不放入插槽。未核实去年同期利润时，不推断低基数。不要调用历史对比。未查询机构覆盖情况，勿断言机构缺席。");
					const check=focused && /现金流|回款/.test(question) ? cashCheck(rows,candidate.codes[0]) : undefined;
					const automatic=check && earningsReview(context(),check);
					if (incident) {
						singleReview = true;
						const ref = (key: string) => ({row: key.split(".").slice(0,2).join("."), field: key.split(".")[2]});
						const refs = JSON.stringify([ref(incident.notice.key), ref(incident.price.key)]);
						prepared.push("【事故影响复核】已自动加入下列核验段落。不要复述、补查或重复调用核验工具。只提交一条结论，四十字内直接回答去留及前提，证据用 " + refs +
							"。不能把事故新闻当成产能损失证明。不要填代价、缺口、伤亡数字或断言资金足够。直接调用 tunmeng_submit。\n" +
							incident.parts.map(p => p.text).join("\n"));
						evidence = "公告标题 " + incident.notice.inline + "，报价快照 " + incident.price.inline + "。";
					} else if(check && automatic) {
						singleReview=true;
						baselineStatus=baselineStatus.split("\n").filter(line=>!line.startsWith("核心判断：")).join("\n");
						reviews.set(check.id+".触发条件",automatic);
						prepared.push("【已自动完成盈利与现金流假设核验、三种预案】本轮仅核定 "+candidate.codes[0]+"，请直接调 tunmeng_submit。analysis 仅提交一句结论和一条持有的前提，重点解释现价依赖哪个情景，引用同段 price 和合理价值区间。不要补查其他上市地，不要重复利润现金流数字、预案或测算，gaps 不能填数字。\n"+automatic.map(p=>p.text).join("\n"));
					} else if (wantsReview) {
						const triggers = [...rows.values()].filter(r => r.source.tool === "tunmeng_research_read" && r.cells["触发条件"]);
						if (triggers.length) prepared.push("核验行 " + triggers.map(r => r.id).join("、") +
							" 的 check.field 必须为「触发条件」，例如 " + JSON.stringify({row: triggers[0].id, field:"触发条件"}) + "。");
					}
					if (focused && !automatic) prepared.push("本题聚焦经营假设。先调 tunmeng_thesis_review 核对最关键的一项，参数里用年报、下一期等文字，不写数字。程序按同年三季报和年报门槛核算缺口，勿用换算数补算。随后提交一句结论及一到两条理由，保留引用占位符。无需重复预案、行情横评或补查无关数据。");
					if (candidate.kind === "decision" && candidate.time === "current" && candidate.codes.length === 1) {
						if (wantsScenario || profile.mode === "deep" && baselineEvidence.length && /估值|收益|情景|剧本|空间/.test(question)) {
							const preview = prepare(() => [scenario = scenarioReturn(context(), {})]);
							prepared.push(preview.content[0].text);
						}
						if (wantsComparison) {
							const preview = prepare(prepareDifference);
							prepared.push(preview.content[0].text);
						}
					}
					const histories = candidate.codes.map(code => notes.read(code)).filter(item => item.revision)
						.map(({ decision, history: _history, shown, ...rest }) => ({ ...rest,
							alreadyShown: wantsComparison ? shown?.slice(0, 8).map(e => [e.published, e.title]) : undefined,
							decision: decision && (profile?.mode !== "brief" || wantsComparison) ? {
							date: decision.date, conclusion: decision.conclusion, watch: decision.watch, stance: decision.stance,
						} : undefined }));
					const guide=incident ? (profile.mode === "deep" ? "B · 深度分析" : "A · 操盘速览") + "。程序已写好理由和下一步。只提交一条持仓结论，严禁用标题推断伤亡或产线情况。" :
						automatic ? "B · 深度分析。已按用户要求预填核验数据和预案，补写一句结论和一个关键理由即可。仅用 {{1}} 等占位符引用同段 evidence。" : templates.guide(profile);
					return result(["【本轮回复模板】\n" + guide + "\n【模板结束】", preset, sectorGuide(), ...prepared, baselineStatus, evidence,
						histories.length ? CONSULTATION_CONTEXT + JSON.stringify(histories) : "",
					].filter(Boolean).join("\n\n") || "场景已核定。按需发出最小查询，或直接提交答案。");
				} catch (error) {
					return result(errorText(error), true);
				} finally { planning = false; }
			},
		});
		pi.registerTool({
			name: consultationTools.compare, label: "对照分时、基准和消息时序",
			description: "本轮计划内的走势对照。盘面解读已自动执行，不要重复调用。其他当前咨询需要分时对照时传空对象，复用已核定的标的、基准和日期。",
			parameters: Type.Object({}, { additionalProperties: false }),
			executionMode: "sequential",
			async execute(_id, _params, signal) {
				if (answer || repairing || planning || !plan?.codes.length || plan.time !== "current" ||
					plan.window && (plan.window.start > date || (plan.window.end ?? date) > date))
					return result("只可在已核定的当前行情计划内查询，补修和交付后不能补查。", true);
				const candidate: Plan = { ...plan, kind: "direct", scenes: ["drawdown"],
					movement: plan.movement ?? plan.compare ?? (plan.window && plan.window.start < (plan.window.end ?? date) ? "recent" : "today") };
				const text = await compare(candidate, signal);
				if (!plan.movement && !plan.compare) plan.benchmarks = candidate.benchmarks;
				return result(text);
			},
		});
		pi.registerTool({
			name: consultationTools.notes, label: "只保存本会话的咨询笔记",
			description: "按本轮已绑定标的 read/update。facts 和 replyTo 只能逐字引用本轮用户。追问时同步提交简短 reply 与 question，再通过 tunmeng_submit 交付。",
			executionMode: "sequential",
			parameters: notesSchema,
			async execute(_id, { action, symbol, reply, ...patch }) {
				try {
					if (repairing) return result("补修只更新答复。", true);
					const code = normalizeCode(symbol);
					if (answer || !plan?.codes.includes(code) || plan.time === "frozen" || plan.time === "hindsight")
						throw new Error("笔记只能用于当前绑定标的的咨询。");
					if (action === "read") {
						const {history: _history,shown: _shown,...record}=notes.read(code);
						return result(JSON.stringify(record));
					}
					if (patch.question && !reply?.trim()) throw new Error("追问须同时提供简短初析 reply。");
					const {history: _history,shown: _shown,...record} = notes.update(code, patch, currentEvidence());
					if (patch.question) expectedQuestion = patch.question;
					return result(JSON.stringify(record) + (patch.question ? "\n请把同一句问题提交到 clarify。" : ""));
				} catch (error) { return result(errorText(error), true); }
			},
		});
		pi.registerTool({
			name: consultationTools.calculate, label: "受控复算估值与收益",
			description: "复算常规财务或交易公式，只能引用本轮取得的数值。不得计算概率、权重或用概率加权。返回正文引用 {{计算N}}。",
			parameters: Type.Object({
				expression: Type.String({ minLength: 1, maxLength: 200 }),
				metric: Type.Union(["估值倍数", "情景收益", "涨跌幅", "股息率", "财务比率", "仓位", "总收益"].map(name => Type.Literal(name))),
				percent: Type.Optional(Type.Boolean()),
			}, { additionalProperties: false }),
			async execute(_id, { expression, percent }) {
				if (repairing) return result("补修只使用本轮已有的结果。", true);
				if (!plan || answer || plan.time === "frozen") return result("当前没有可以用于复算的本轮咨询证据。", true);
				if (calculations.length >= 18) return result("本轮复算已达上限。", true);
				const inputs = [request.text, ...currentEvidence().map(item => item.text), ...calculations.map(item => item.value)]
					.flatMap(text => text.split("\n")).filter(line => !/概率|胜率|加权|权重|置信|probability/i.test(line)).join("\n");
				const value = calculateGroundedExpression(expression, inputs);
				if (value === undefined) return result("算式含未经核验的数字或不支持的算符。使用 WeStock 本轮记录或用户明确给出的数值。", true);
				const display = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 4 }).format(value * (percent ? 100 : 1)) + (percent ? "%" : "");
				calculations.push({ equation: expression, value: display });
				return result(`{{计算${calculations.length}}}｜${expression} ≈ ${display}`);
			},
		});
		pi.registerTool({
			name: consultationTools.submit, label: "校验并交付咨询答复",
			description: "行情和投资咨询用 structured。按本轮模板组织 analysis，在句中用 {{1}} 或 {{指标1}} 嵌入本条 evidence 的真实数据。facts 只列另需展示的字段。程序核验证据，正文省略数据平台与来源清单。禁止手写数字、公式和概率。仅补修一次。",
			parameters: submissionSchema,
			executionMode: "sequential",
			async execute(_id, params) {
				if (answer) return result("答复已交付。");
				if (submitted) return result("当前步骤已经接收一次提交。", true);
				submitted = true;
				const clarify = params.clarify?.trim();
				const prose = [clarify, params.answer, ...params.structured?.analysis?.map(p => p.text) ?? [],
					...params.structured?.gaps ?? []].filter(Boolean).join("\n");
				const checked = await resolve();
				if (checked.clarify || plan && !safePlan() || conflictsWithPrior(prose, checked, request, market)) {
					subjectAudit("submit", false);
					return reject([{ field: "subject", code: "scope_mismatch" }]);
				}
				const invalidClarify = Boolean(clarify && (subjectiveRating(clarify, question) || !/^[^？?\r\n]+[？?]$/.test(clarify) ||
					/[<>@]|https?:/.test(clarify) || expectedQuestion && expectedQuestion !== clarify));
				if (!plan) {
					if (clarify && !invalidClarify && !params.structured && !params.answer) {
						answer = clarify;
						return result("已保留澄清问题。");
					}
					return reject([{ field: "clarify", code: "need_plan" }]);
				}
				if (params.structured) {
					sawStructured = true;
					const submission = clarify ? params.structured : entrySubmission(params.structured, support);
					const verified = verifyReply(submission, rows, plan, date, { items: calculations, user: request.text, inlineRange: entryBrief });
					if (checked.codes.length && plan.kind === "decision") {
						verified.analysis = verified.analysis.filter((part, i) => {
							if (part.section !== "结论" || part.facts.some(f => f.code && plan!.codes.includes(f.code))) return true;
							verified.issues.push({ field: "analysis[" + i + "].evidence", code: "scope_mismatch" });
							return false;
						});
					}
					if ((profile?.mode === "change" || wantsChange(question)) && plan.codes.length === 1) {
						const record = notes.read(plan.codes[0]);
						checkNewClaims(verified, record.decision, record.shown ?? [], instant.getTime());
					}
					if (params.structured.timeline && !plan.compare) {
						if (!timeline) verified.issues.push({ field: "timeline", code: "invalid_reply" });
						else {
							const preset = timeline.analysis;
							const extra = verified.analysis.filter(a => !preset.some(p => p.section === a.section));
							verified.analysis = [...preset, ...extra.map(a => ({ ...a, order: a.order + preset.length }))];
							verified.issues = verified.issues.filter(issue => issue.code !== "empty_reply");
						}
					}
					if (incident && !clarify && !verified.analysis.some(p => p.section === "结论") &&
						!accepted?.analysis.some(p => p.section === "结论") && !verified.issues.length)
						verified.issues.push({ field: "analysis[0].text", code: "invalid_reply" });
					if (invalidClarify) verified.issues.push({ field: "clarify", code: "clarification" });
					else verified.clarify = clarify;
					const rejected = accepted?.issues ?? [];
					accepted = mergeVerified(accepted, verified);
					if (checked.source === "comparison" && !clarify) {
						const coverage = new Set([...accepted.facts, ...accepted.analysis.flatMap(p => p.facts)].map(f => f.code));
						if (checked.codes.some(code => !coverage.has(code))) {
							return reject([{ field: "comparison", code: "scope_mismatch" }]);
						}
					}
					const hasFacts = accepted.facts.length || accepted.analysis.length;
					const issues = verified.issues.filter(issue => issue.code !== "empty_reply" || !hasFacts && !clarify);
					const nextStepOnly = entryBrief && !clarify && accepted.analysis.some(part => part.section === "结论") &&
						accepted.analysis.some(part => part.section === "理由") && issues.length > 0 && issues.every(issue => {
							const match = /^analysis\[(\d+)\]/.exec(issue.field);
							return match && params.structured!.analysis?.[Number(match[1])]?.section === "下一步";
						});
					const restored = support?.supported && !clarify && accepted.analysis.some(p => p.section === "结论") &&
						issues.length > 0 && issues.every(issue => {
							const match = /^analysis\[(\d+)\]/.exec(issue.field);
							return match && ["理由","下一步","代价","估值"].includes(params.structured!.analysis?.[Number(match[1])]?.section ?? "");
						});
					if (issues.length && !nextStepOnly && !restored) return reject(issues);
					if (restored) audit?.record({event:"entry_recovered", codes:[...new Set(issues.map(issue=>issue.code))]});
					if (nextStepOnly) audit?.record({ event: "reply_check", accepted: false, dropped: issues.length,
						codes: [...new Set(issues.map(issue => issue.code))] });
					// A concise decision reply can provide facts without a verdict when evidence is insufficient.
					const rejectedItems = new Set(rejected.filter(issue => issue.code !== "empty_reply")
						.map(issue => issue.field.split(".")[0]));
					const needsRepair = (prefix: string) => [...rejectedItems].filter(item => item.startsWith(prefix)).length;
					const omitted = verified.facts.length < needsRepair("facts[") ||
						verified.analysis.length < needsRepair("analysis[") || verified.gaps.length < needsRepair("gaps[") ||
						rejectedItems.has("clarify") && !verified.clarify;
					partial = Boolean(omitted || hasFacts && !accepted.analysis.length && plan.kind === "decision" && !accepted.clarify);
					if (support?.supported && !accepted.clarify) partial = !accepted.analysis.some(p => p.section === "结论");
					if (entryBrief && !support && !accepted.clarify) partial = true;
					delivered = assemble(accepted);
					answer = renderVerified(delivered, plan, partial, { profile });
					audit?.record({ event: "reply_check", accepted: true, dropped: 0, codes: [] });
					return result("校验通过，答复已保存。");
				}
				if (clarify && !invalidClarify && !params.answer && !sawStructured && !rows.size) {
					answer = clarify;
					return result("已保留澄清问题。");
				}
				if (invalidClarify) return reject([{ field: "clarify", code: "clarification" }]);
				if (params.answer && subjectiveRating(params.answer, question)) return reject([{ field: "answer", code: "probability_basis" }]);
				if (!params.answer?.trim() || sawStructured || plan.kind === "decision" ||
					request.intake || market.evidence.some(item => item.usable && item.tool !== "tunmeng_market_search")) {
					return reject([{ field: "structured", code: "invalid_reply" }]);
				}
				try {
					answer = deliver({ answer: params.answer, clarify }, {
						decision: false,
						deep: profile?.mode === "deep",
						hindsight: plan.time === "hindsight",
						evidence: currentEvidence(),
						basis: request.text,
						calculations,
					});
					return result("校验通过，本次答复已保存。");
				} catch (error) {
					audit?.record({ event: "reply_check", accepted: false, dropped: 1, codes: ["invalid_reply"] });
					return result(errorText(error), true);
				}
			},
		});
	};
	function assemble(reply: VerifiedReply): VerifiedReply {
		if (plan?.movement && !reply.clarify && (!reply.analysis.length ||
			partial && !reply.analysis.some(p => p.section === "结论" && p.facts.length))) {
			const checked = timeline ?? movementSummary(plan, rows, date, question, cutoffSeconds);
			if (checked) return checked;
		}
		const additions = [...reviews.values()].flat();
		if (entryBrief && plan && !reply.clarify) {
			reply = assembleEntry(reply, support, partial);
			// Only a committed same-day decision can establish the previous stance.
			// Quotes, the verdict and all calculations above are fresh each turn.
			const prior = priorContext();
			if (support?.supported && support.drop && prior?.codes.length === 1 && prior.codes[0] === plan.codes[0] &&
				prior.answer.includes(date) && quickMovementPlan(plan.codes[0], prior.subjectName, prior.user, date)) {
				const previous = notes.read(plan.codes[0]).decision;
				if (previous?.code === plan.codes[0] && previous.date === date && previous.at &&
					Date.parse(previous.at) <= instant.getTime() && previous.stance && reply.stance &&
					["偏积极","偏中性","偏谨慎"].includes(previous.stance)) {
					const change = previous.stance === reply.stance ? "与上次买入判断一致，仍然" + reply.stance + "。" :
						"今天的买入判断从" + previous.stance + "调整为" + reply.stance + "。";
					additions.push({ section: "变化", text: change, facts: [], displayed: [], order: 0 });
				}
			}
		}
		if (entryBrief && plan && !reply.clarify && !reply.analysis.some(p => p.section === "下一步")) {
			const step = briefNextStep(rows, plan, date);
			additions.push(step);
			audit?.record({ event: "brief_next_step", supported: step.facts.length > 0 });
		}
		if (sector) {
			additions.push(...sector.analysis.map(p => ({ ...p, section: "理由" })));
			reply = { ...reply, gaps: [...reply.gaps, ...sector.gaps] };
		}
		if (incident) {
			additions.push(...incident.parts);
			const conclusion = reply.analysis.find(p => p.section === "结论");
			if (conclusion) reply = { ...reply, analysis: [conclusion, ...reply.analysis.filter(p =>
				p.section === "风险" && p.facts.some(f => f.field === "title" && f.key !== incident!.notice.key))] };
		}
		if(profile?.mode==="followup" && additions.some(a=>a.section==="概率")) {
			for(let i=additions.length-1;i>=0;i--) if(additions[i].section!=="概率") additions.splice(i,1);
		}
		if (scenario) additions.push(scenario);
		if (difference) {
			const { part, stance } = difference;
			const change = !stance || !reply.stance ? "" : stance === reply.stance ?
				"本轮仍为" + stance + "。" : "判断从" + stance + "调整为" + reply.stance + "。";
			const summary=profile?.mode==="change" ? part.text.split("\n\n").slice(1).filter(s=>!s.startsWith("上次关注")).join("") : part.text;
			if(summary||change) additions.push({ ...part, text: [summary, change].filter(Boolean).join("\n\n") });
		}
		if (additions.length) reply = { ...reply, analysis: [...reply.analysis, ...additions] };
		if (!plan?.compare || !timeline) return reply;
		const parts = timeline.analysis.filter(p => p.section === "走势");
		const summary = { section: "盘面", text: parts.map(p => p.text).join(""), facts: parts.flatMap(p => p.facts),
			displayed: parts.flatMap(p => p.displayed), order: -1 };
		return { ...reply, analysis: [summary, ...reply.analysis.filter(p => p.section !== "走势" ||
			!p.facts.some(f => f.source === "分时对照"))] };
	}
	return {
		date,
		get question() { return request.text; },
		get compactEntry() { return !!support?.supported; },
		get repairLimitMs() {
			return profile?.mode === "brief" || profile?.mode === "direct" || !request.deep && (!profile || plan?.movement) ? 8_000 : 35_000;
		},
		get prior() { return priorContext(); },
		get subject() { return binding?.codes.length ? binding : undefined; },
		tryFollowup,
		replyStyle: templates.style,
		factory,
		get answered() { return Boolean(answer); },
		get partial() { return partial; },
		get repairing() { return repairing; },
		beginRepair() {
			repairing = true;
			submitted = false;
		},
		finishPartial() {
			if (answer) return;
			if (!plan && binding?.codes.length) {
				answer = "本次未能完成 " + binding.codes.join("、") + " 的查询，暂时无法给出可靠判断。";
				partial = true;
				audit?.record({ event: "reply_partial", facts: 0, retainedAnalysis: 0 });
				return;
			}
			if (!plan || !safePlan()) return;
			let verified = accepted ?? { facts: [], analysis: [], gaps: [], issues: [] };
			if (binding?.source === "comparison") {
				const covered = new Set([...verified.facts, ...verified.analysis.flatMap(p => p.facts)].map(f => f.code));
				if (binding.codes.some(c => !covered.has(c))) {
					verified = { facts: [], analysis: [], issues: [], gaps: ["未完成双方同口径核对，暂时不能给出比较结论。"] };
				}
			}
			const facts = verified.facts.length || verified.analysis.length || entryBrief && (!support || support.supported) ||
				plan.movement && plan.codes.length === 1 ? [] : fallbackFacts(rows, plan, date);
			const hasFacts = facts.length || verified.facts.length || verified.analysis.length;
			const hadRead = market.evidence.some(item => item.tool !== "tunmeng_market_search");
			if (!hasFacts && !verified.clarify && !hadRead && !binding?.codes.length) return;
			partial = true;
			delivered = assemble(verified);
			answer = renderVerified(delivered, plan, true, { profile, autoFacts: facts,
				missing: hasFacts || delivered.analysis.length || delivered.gaps.length ? [] : ["本轮没有取得足以引用的匹配资料。"] });
			audit?.record({ event: "reply_partial", facts: facts.length + delivered.facts.length, retainedAnalysis: delivered.analysis.length });
		},
		finish(): ConsultResult {
			if (plan && !safePlan()) {
				subjectAudit("finish", false);
				return { text: "本轮标的核对未通过，请补充证券代码。", codes: [], answered: true, partial: true, commit() {} };
			}
			subjectAudit("finish", true);
			const codes = explanation && !suspectPrior ? [...request.prior?.codes ?? []] :
				answer ? [...(plan?.codes ?? (historyOnly && priorCode ? [priorCode] : partial ? binding?.codes ?? [] : []))] : [];
			const subjectName = codes.length === 1 ? binding?.names[0] ??
				(priorContext()?.codes.length === 1 ? priorContext()?.subjectName : undefined) ??
				[...rows.values()].find(row => row.code === codes[0] && row.cells.name)?.cells.name : undefined;
			return {
				text: answer && binding?.notice ? answer + "\n\n" + binding.notice : answer || unavailable,
				codes,
				subjectName,
				pendingSubject,
				answered: Boolean(answer),
				...(partial ? { partial } : {}),
				commit() {
					if (!answer) return;
					const symbol = plan?.time === "current" && plan.codes.length === 1 ? plan.codes[0] : undefined;
					const shown = symbol && delivered ? { code: symbol, events: displayedEvents(delivered, answer, symbol) } : undefined;
					if (partial) { notes.commit(answer, shown, true); return; }
					const conclusion = delivered?.analysis.find(p => p.section === "结论");
					if (plan?.kind === "decision" && plan.time === "current" && plan.codes.length === 1 && delivered && conclusion && !delivered.clarify) {
						const code = plan.codes[0];
						const facts = [...delivered.facts, ...delivered.analysis.flatMap(a => a.facts)];
						const price = facts.find(f =>
							f.field === "price" && f.source === "行情" && f.code === code && f.time);
						const watch = delivered.analysis.find(a => a.section === "假设") ?? delivered.analysis.find(a => a.section === "下一步");
						const assessment = delivered.analysis.find(p => p.section === "概率")?.text ??
							(probabilitySnapshot || cashReview ? delivered.analysis.find(p => p.section === "理由")?.text : undefined);
						notes.saveDecision({ code, date, cash, cashReview, assessment, probability: probabilitySnapshot || delivered.analysis.some(p=>p.section==="概率"), conclusion: conclusion.text, stance: delivered.stance,
							price: price?.inline, currency: price?.currency, priceTime: price?.time, watch: watch?.text.split("\n")[0],
							indicators: decisionIndicators(code, facts, rows), references: decisionReferences(delivered) +
								(probabilitySnapshot && cash?.value && cash.value.startsWith(cash.year+"-09-30") ?
									"\n\n**核算口径** 单季优先取披露值。缺少时，第三季度用前三季度累计减半年累计，第四季度用当年全年减前三季度累计。历史对照仅用于定性判断。" : "") });
					}
					notes.commit(answer, shown);
				},
			};
		},
	};
}
