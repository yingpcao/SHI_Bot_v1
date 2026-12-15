import { Type } from "typebox";
import { today, isDate } from "../core/config.ts";
import type { ConsultRun } from "../core/consult-runs.ts";
import { createConsultationRecord, CONSULTATION_CONTEXT } from "./notes.ts";
import { calculateGroundedExpression } from "./numbers.ts";
import { WESTOCK_TOOLS, normalizeCode } from "./market/tools.ts";
import { type Plan, normalizePlan, planSchema, readPlanEvidence } from "./routes.ts";
import { createMarketReader, extractSymbols, type MarketCall } from "./market/reader.ts";
import { deliver, submitSchema } from "./delivery.ts";
import { fallbackFacts, indexedEvidence, mergeVerified, renderVerified, structuredReplySchema, verifyReply,
	type EvidenceRow, type ReplyIssue, type VerifiedReply } from "./structured-reply.ts";
import type { PublishedBaselineReader, ToolEvidence } from "./evidence.ts";
import { INTAKE_TOPICS, type ConsultationIntake } from "./intake.ts";
import type { ExtensionFactory, PromptOptions } from "@earendil-works/pi-coding-agent";

export interface PriorTurn {
	codes: string[];
	user: string;
	answer: string;
}
export interface ConsultResult {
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
	plan: "tunmeng_plan",
	notes: "tunmeng_consultation_notes",
	calculate: "tunmeng_calculate",
	submit: "tunmeng_submit",
} as const;
export const SHI_TOOL_NAMES = [...WESTOCK_TOOLS.map(tool => tool.name), ...Object.values(consultationTools)];
const unavailable = "本次未能完成咨询。请稍后重试，或用标的代码和具体问题缩小查询范围。";
const submissionSchema = Type.Object({
	answer: Type.Optional(Type.String({ minLength: 1, maxLength: 12_000, description: "只用于没有行情证据的常识、解释或原文改写。" })),
	structured: Type.Optional(structuredReplySchema),
	clarify: submitSchema.properties.clarify,
}, { additionalProperties: false });
const issueHelp: Record<ReplyIssue["code"], string> = {
	invalid_reply: "请提交有效答复。有市场证据时使用 structured。",
	row_unknown: "引用工具表格中实际存在的行。",
	field_missing: "选择该行真实存在且有值的字段。",
	scope_mismatch: "核对证券代码和查询范围。",
	date_mismatch: "引用符合本轮时间要求的来源行。",
	currency_mismatch: "沿用来源币种，或省略由程序显示。",
	text_unverified: "这里仅写不带数字的分析或缺口，把数字和日期改为事实引用。",
	empty_reply: "请引用至少一个可以核实的事实。",
	need_plan: "须先核定咨询范围或发出一个明确的澄清问题。",
	clarification: "保留一个完整关键问题，并与已记下的问题保持一致。",
};

export function createShiExtension(request: ConsultRequest, baseline?: PublishedBaselineReader, audit?: ConsultRun | null) {
	const date = today(new Date(Number.isFinite(request.time) ? request.time! : Date.now()));
	const known = new Set([...extractSymbols(request.text), ...(request.prior?.codes ?? [])]);
	const notes = createConsultationRecord({ ...request, message: request.text, directory: request.noteDirectory });
	const calculations: { equation: string; value: string }[] = [];
	const baselineEvidence: ToolEvidence[] = [];
	let plan: Plan | undefined;
	let answer = "";
	let partial = false;
	let accepted: VerifiedReply | undefined;
	let repairing = false;
	let submitted = false;
	let sawStructured = false;
	const rows = new Map<string, EvidenceRow>();
	let evidenceCount = 0;
	let planning = false;
	let expectedQuestion: string | undefined;
	const rawHistory = /(?:回到|站在|截至|按).{0,20}(?:当时|那时|当天).{0,14}(?:判断|能知道|信息|证据)/.test(request.text);
	const hindsightRequested = /事后|后见|回头看|回看后来/.test(request.text) &&
		!/(?:不|勿|禁止|拒绝).{0,10}(?:事后|后见|事后信息)/.test(request.text);
	const searchRequired = "请先明确标的和基准：未知代码先通过 tunmeng_market_search 核对。";
	const currentEvidence = () => [...market.evidence.filter(item => item.usable), ...baselineEvidence];

	function checkCall({ tool, params }: MarketCall): string | undefined {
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
			if (supplied.some(code => typeof code !== "string" || !authorized.has(normalizeCode(code)))) return searchRequired;
		} catch { return searchRequired; }
	}
	const market = createMarketReader(checkCall, audit, source => {
		if (source.tool === "tunmeng_market_search") return source.text;
		const indexed = indexedEvidence(source, "E" + ++evidenceCount);
		for (const row of indexed.rows) rows.set(row.id, row);
		return indexed.text;
	});

	function reject(issues: ReplyIssue[]) {
		audit?.record({ event: "reply_check", accepted: false, dropped: issues.length, codes: [...new Set(issues.map(issue => issue.code))] });
		return result(JSON.stringify(issues.map(issue => ({ ...issue, hint: issueHelp[issue.code] }))) +
			"\n仅有一次补修。重交需要修正的字段，已核实字段会保留，无依据的字段可以省略。", true);
	}

	const factory: ExtensionFactory = pi => {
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
				try {
					// Use the selected scene when a decision plan has no more specific route.
					const topic = request.intake && INTAKE_TOPICS[request.intake.topic].scene;
					const candidate = normalizePlan(topic && topic !== "quote" && params.kind === "decision" && !params.scenes.length &&
						(params.time === "current" || params.time === "hindsight")
						? { ...params, scenes: [topic] } : params, date);
					if (candidate.time === "hindsight" && !hindsightRequested) throw new Error("只有用户明确要求事后回看时可添加后见信息。");
					if (rawHistory && !hindsightRequested && candidate.time !== "frozen") throw new Error("该请求要求使用当时已冻结的证据。请选择 frozen。");
					const searched = market.evidence.filter(item => item.usable && item.tool === "tunmeng_market_search")
						.flatMap(item => extractSymbols(item.text));
					const codes = [...candidate.codes, ...(candidate.benchmarks ?? [])];
					if (codes.some(code => !known.has(code) && !searched.includes(code))) throw new Error(searchRequired);
					for (const code of codes) known.add(code);
					planning = true;
					plan = candidate;
					if (candidate.time === "frozen") {
						answer = `当前独立模式没有可核验的 ${candidate.date} 冻结证据。本次无法按当日可知信息完成判断。`;
						return result("已记录历史冻结证据不足的答复。结束本轮。");
					}
					let baselineStatus = "独立模式未接入已发布屯蒙基线。";
					if (baseline && candidate.kind === "decision") {
						const responses = await Promise.allSettled(candidate.codes.map(code =>
							baseline.readPublished(code, date, signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000))));
						for (const [index, response] of responses.entries()) {
							if (response.status !== "fulfilled" || !response.value) continue;
							const item = response.value;
							if (item.code !== candidate.codes[index] || !item.version.trim() || !item.shareableSummary.trim() ||
								!isDate(item.publishedOn) || !isDate(item.evidenceThrough) || item.publishedOn > date || item.evidenceThrough > item.publishedOn) continue;
							baselineEvidence.push({ tool: "published_baseline", text: `屯蒙已发布内部基线｜${item.code}｜版本 ${item.version}｜发布于 ${item.publishedOn}｜证据截止 ${item.evidenceThrough}\n${item.shareableSummary.slice(0, 6000)}` });
						}
						baselineStatus = baselineEvidence.map(item => item.text).join("\n\n") || "本轮标的无可核验的已发布基线。";
					}
					const evidence = await readPlanEvidence(candidate, date, market, signal);
					const histories = candidate.codes.map(code => notes.read(code)).filter(item => item.revision);
					return result([candidate.kind === "decision" ? baselineStatus : "", evidence,
						histories.length ? CONSULTATION_CONTEXT + JSON.stringify(histories) : "",
					].filter(Boolean).join("\n\n") || "场景已核定。按需发出最小查询，或直接提交答案。");
				} catch (error) {
					return result(errorText(error), true);
				} finally { planning = false; }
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
					if (action === "read") return result(JSON.stringify(notes.read(code)));
					if (patch.question && !reply?.trim()) throw new Error("追问须同时提供简短初析 reply。");
					const record = notes.update(code, patch, currentEvidence());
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
			description: "行情和投资咨询用 structured，事实引用工具表格的行与字段，程序添加数值、口径、标题。分析写有证据的定性判断，缺口单列。本入口不提交概率或手写公式。最多补修一次。",
			parameters: submissionSchema,
			executionMode: "sequential",
			async execute(_id, params) {
				if (answer) return result("答复已交付。");
				if (submitted) return result("当前步骤已经接收一次提交。", true);
				submitted = true;
				const clarify = params.clarify?.trim();
				const invalidClarify = Boolean(clarify && (!/^[^？?\r\n]+[？?]$/.test(clarify) ||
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
					const verified = verifyReply(params.structured, rows, plan, date);
					if (invalidClarify) verified.issues.push({ field: "clarify", code: "clarification" });
					else verified.clarify = clarify;
					const rejected = accepted?.issues ?? [];
					accepted = mergeVerified(accepted, verified);
					const hasFacts = accepted.facts.length || accepted.analysis.length;
					const issues = verified.issues.filter(issue => issue.code !== "empty_reply" || !hasFacts && !clarify);
					if (issues.length) return reject(issues);
					// A concise decision reply can provide facts without a verdict when evidence is insufficient.
					const rejectedItems = new Set(rejected.filter(issue => issue.code !== "empty_reply")
						.map(issue => issue.field.split(".")[0]));
					const needsRepair = (prefix: string) => [...rejectedItems].filter(item => item.startsWith(prefix)).length;
					const omitted = verified.facts.length < needsRepair("facts[") ||
						verified.analysis.length < needsRepair("analysis[") || verified.gaps.length < needsRepair("gaps[") ||
						rejectedItems.has("clarify") && !verified.clarify;
					partial = Boolean(omitted || hasFacts && (!accepted.analysis.length && plan.kind === "decision" || accepted.gaps.length));
					answer = renderVerified(accepted, plan, partial);
					audit?.record({ event: "reply_check", accepted: true, dropped: 0, codes: [] });
					return result("校验通过，答复已保存。");
				}
				if (clarify && !invalidClarify && !params.answer && !sawStructured && !rows.size) {
					answer = clarify;
					return result("已保留澄清问题。");
				}
				if (invalidClarify) return reject([{ field: "clarify", code: "clarification" }]);
				if (!params.answer?.trim() || sawStructured || plan.kind === "decision" ||
					request.intake || market.evidence.some(item => item.usable && item.tool !== "tunmeng_market_search")) {
					return reject([{ field: "structured", code: "invalid_reply" }]);
				}
				try {
					answer = deliver({ answer: params.answer, clarify }, {
						decision: false,
						deep: Boolean(request.deep) || /详细|展开|完整分析|深度/.test(request.text),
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
	return {
		date,
		factory,
		get answered() { return Boolean(answer); },
		get partial() { return partial; },
		get repairing() { return repairing; },
		beginRepair() {
			repairing = true;
			submitted = false;
		},
		finishPartial() {
			if (answer || !plan) return;
			const verified = accepted ?? { facts: [], analysis: [], gaps: [], issues: [] };
			const facts = verified.facts.length || verified.analysis.length ? [] : fallbackFacts(rows, plan, date);
			const hasFacts = facts.length || verified.facts.length || verified.analysis.length;
			const hadRead = market.evidence.some(item => item.tool !== "tunmeng_market_search");
			if (!hasFacts && !verified.clarify && !hadRead) return;
			answer = renderVerified(verified, plan, true, facts, hasFacts ? [] : ["本轮没有取得足以引用的匹配资料。"]);
			partial = true;
			audit?.record({ event: "reply_partial", facts: facts.length + verified.facts.length, retainedAnalysis: verified.analysis.length });
		},
		finish(): ConsultResult {
			return {
				text: answer || unavailable,
				codes: answer ? plan?.codes ?? [] : [],
				answered: Boolean(answer),
				...(partial ? { partial } : {}),
				commit() { if (answer && !partial) notes.commit(answer); },
			};
		},
	};
}
