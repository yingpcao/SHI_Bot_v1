import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	ModelRuntime, SessionManager, createAgentSessionFromServices, createAgentSessionRuntime,
	createAgentSessionServices, type AgentSessionEvent, type AgentSessionRuntime, type PromptOptions,
} from "@earendil-works/pi-coding-agent";
import { CFG, ROOT, log } from "../core/config.ts";
import { startConsultRun, type ConsultRun } from "../core/consult-runs.ts";
import { shiPiDir } from "../core/project.ts";
import type { PublishedBaselineReader } from "./evidence.ts";
import { createBaselineReader } from "./baseline-drive.ts";
import { INTAKE_TOPICS, intakeFocus } from "./intake.ts";
import { createShiExtension, SHI_TOOL_NAMES, unavailable, type ConsultRequest } from "./extension.ts";

export type { ConsultRequest, PriorTurn } from "./extension.ts";
const knownTools = new Set<string>(SHI_TOOL_NAMES);

interface ConsultOptions {
	baseline?: PublishedBaselineReader | "auto";
	timeoutMs?: number;
	deadline?: number;
	signal?: AbortSignal;
	onEvent?: (event: AgentSessionEvent) => void;
	run?: ConsultRun | null;
}

let models: { agentDir: string; runtime: Promise<ModelRuntime> } | undefined;
export async function configuredModel() {
	const agentDir = shiPiDir();
	if (models?.agentDir !== agentDir) {
		models = { agentDir, runtime: ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		}) };
	}
	const runtime = await models.runtime;
	const spec = CFG.pi?.model;
	if (!spec) return { runtime, agentDir };
	const separator = spec.indexOf("/");
	const model = separator > 0 ? runtime.getModel(spec.slice(0, separator), spec.slice(separator + 1)) : undefined;
	if (!model) throw new Error("config.json 中的 pi.model 无法匹配 Pi 模型，请填写 provider/model。");
	return { runtime, agentDir, model };
}

async function openHost(turn: ReturnType<typeof createShiExtension>) {
	const systemPrompt = readFileSync(new URL("../../.pi/SYSTEM.md", import.meta.url), "utf8").trimEnd() + "\n\n" + turn.replyStyle;
	const { runtime, model, agentDir } = await configuredModel();
	const host = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd, agentDir, modelRuntime: runtime,
			resourceLoaderOptions: {
				noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true,
				extensionFactories: [{ name: "shi", factory: turn.factory }],
				systemPromptOverride: () => systemPrompt,
				appendSystemPromptOverride: () => [],
			},
		});
		const created = await createAgentSessionFromServices({
			services, sessionManager, sessionStartEvent, model, noTools: "builtin", tools: SHI_TOOL_NAMES,
			thinkingLevel: CFG.pi?.thinking,
		});
		return { ...created, services, diagnostics: services.diagnostics };
	}, { cwd: ROOT, agentDir, sessionManager: SessionManager.inMemory(ROOT) });
	try {
		const { session } = host;
		await session.bindExtensions({
			mode: "print",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: opts => host.newSession(opts),
				fork: async entry => ({ cancelled: (await host.fork(entry)).cancelled }),
				navigateTree: async (entry, opts) => ({ cancelled: (await session.navigateTree(entry, opts)).cancelled }),
				switchSession: async (path, opts) => ({ cancelled: (await host.switchSession(path, opts)).cancelled }),
				reload: async () => session.reload(),
			},
		});
		const finishTurn = session.agent.finishTurn;
		session.agent.finishTurn = async (completed, signal) => {
			if (turn.answered || turn.repairing || completed.toolResults.some(result => result.toolName === "tunmeng_submit"))
				return { action: "end" } as const;
			const decision = await finishTurn?.call(session.agent, completed, signal);
			return decision || undefined;
		};
		return host;
	} catch (error) {
		await host.dispose();
		throw error;
	}
}

class ConsultationError extends Error {
	readonly reason: "timeout" | "model_error";
	constructor(reason: ConsultationError["reason"], message: string) {
		super(message);
		this.reason = reason;
	}
}

async function runTurn(host: AgentSessionRuntime, text: string, options: PromptOptions, timeoutMs: number,
	{ signal, onEvent }: ConsultOptions, audit: ConsultRun | null) {
	if (signal?.aborted) return;
	let timer: NodeJS.Timeout | undefined;
	let cancel: (() => void) | undefined;
	let providerError: string | undefined;
	let modelStart = performance.now();
	let firstDeltaMs: number | undefined;
	const { session } = host;
	const off = session.subscribe(event => {
		if (audit) {
			if (event.type === "turn_start") {
				modelStart = performance.now();
				firstDeltaMs = undefined;
				audit.record({ event: "model_turn" });
			} else if (event.type === "message_update" && event.message.role === "assistant" &&
				event.assistantMessageEvent.type.endsWith("_delta") && firstDeltaMs === undefined) {
				firstDeltaMs = Math.round(performance.now() - modelStart);
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const { input, output, cacheRead } = event.message.usage;
				audit.record({ event: "model_timing", durationMs: Math.round(performance.now() - modelStart),
					firstDeltaMs, inputTokens: input, outputTokens: output, cacheRead });
			}
			else if (event.type === "auto_retry_start") audit.record({ event: "model_retry", attempt: event.attempt, delayMs: event.delayMs });
			else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
				const tool = knownTools.has(event.toolName) ? event.toolName : "unknown";
				if (event.type === "tool_execution_start") audit.record({ event: "tool_start", tool });
				else {
					audit.record({ event: "tool_end", tool, failed: event.isError, durationMs: event.durationMs });
					if (tool === "tunmeng_submit" && event.isError && event.durationMs === undefined)
						audit.record({ event: "reply_check", accepted: false, dropped: 1, codes: ["invalid_arguments"] });
				}
			}
		}
		onEvent?.(event);
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		if (event.message.stopReason === "error") providerError = event.message.errorMessage;
	});
	try {
		const stop = new Promise<"timeout" | "cancelled">(done => {
			timer = setTimeout(() => done("timeout"), timeoutMs);
			cancel = () => done("cancelled");
			signal?.addEventListener("abort", cancel, { once: true });
		});
		const result = await Promise.race([session.prompt(text, options).then(() => "done" as const), stop]);
		if (result !== "done") {
			void session.abort().catch(() => {});
			if (result === "timeout") throw new ConsultationError("timeout", "Pi 咨询超时");
			return;
		}
		if (providerError) throw new ConsultationError("model_error", "Pi 模型调用失败");
	} finally {
		clearTimeout(timer);
		if (cancel) signal?.removeEventListener("abort", cancel);
		off();
	}
}

export async function consult(request: ConsultRequest, options: ConsultOptions = {}) {
	const ownsRun = options.run === undefined;
	const audit = ownsRun ? startConsultRun("sdk", request.deep, request.messageId) : options.run ?? null;
	const { signal } = options;
	const deadline = Math.min(options.deadline ?? Infinity, Date.now() + (options.timeoutMs ?? 240_000));
	const remaining = (max: number) => Math.min(max, deadline - Date.now());
	let hostPhase: "host_setup" | "host_dispose" = "host_setup";
	try {
		if (signal?.aborted || remaining(1) <= 0) {
			audit?.setOutcome(signal?.aborted ? "cancelled" : "expired");
			return { text: unavailable, codes: [], answered: false, commit() {} };
		}
		const baseline = options.baseline === "auto" ? createBaselineReader(audit) : options.baseline;
		const turn = createShiExtension(request, baseline, audit);
		const budget=AbortSignal.timeout(Math.max(1,Math.ceil(remaining(240_000))));
		const followupSignal=signal ? AbortSignal.any([signal,budget]) : budget;
		await turn.tryFollowup(followupSignal);
		if(followupSignal.aborted) {
			audit?.setOutcome(signal?.aborted?"cancelled":"expired");
			return {text: unavailable,codes:[],answered:false,commit(){}};
		}
		if (turn.answered) {
			audit?.setOutcome(turn.partial?"partial":"answered");
			return turn.finish();
		}
		audit?.record({ event: "host_start" });
		const host = await openHost(turn);
		let failure: "expired" | "timeout" | "failed" | undefined;
		try {
			const topic = request.intake && INTAKE_TOPICS[request.intake.topic];
			const prior = turn.prior;
			const payload = JSON.stringify({
				北京时间自然日: turn.date,
				模式: request.deep ? "/consult 深度拆解" : "按请求判断",
				卡片选项: request.intake && topic && {
					类型: topic.label, 场景: topic.scene, 关注点: intakeFocus(request.intake.topic),
					标的: request.intake.subject, 补充问题: request.intake.question,
				},
				本轮用户请求: turn.question,
				本轮附件资料: request.attachments,
				本轮核定标的: turn.subject,
				前一轮可引用的会话资料: prior && { user: prior.user, codes: prior.codes, answer: prior.answer },
			});
			const firstBudget = remaining(Infinity);
			if (firstBudget <= 0) failure = "expired";
			else {
				await runTurn(host, payload, { images: request.images }, firstBudget, options, audit);
				const retryBudget = remaining(turn.repairLimitMs);
				if (!signal?.aborted && !turn.answered && retryBudget > 0) {
					turn.beginRepair();
					audit?.record({ event: "submit_retry" });
					const repair = turn.compactEntry ?
						"已核实当日报价、估值和观察条件。只调用 tunmeng_submit，参数只填 structured.stance（偏谨慎、偏中性或偏积极）。程序负责证据引用，勿重写段落。" :
						"只调用 tunmeng_submit 修正被退回的段落。已核实段落会保留。证据不够的段落省略，下一步缺失时由程序补齐。不要再查数据。";
					await runTurn(host, repair, {}, retryBudget, options, audit);
				}
			}
		} catch (error) {
			if (!signal?.aborted) {
				const reason = error instanceof ConsultationError ? error.reason : "runtime";
				failure = reason === "timeout" ? "timeout" : "failed";
				audit?.record({ event: "consultation_error", reason });
				log("consult", (audit ? `run=${audit.id}｜` : "") + (error instanceof Error ? error.message : String(error)).slice(0, 200));
			}
		} finally {
			hostPhase = "host_dispose";
			await host.dispose();
		}
		if (!signal?.aborted && failure !== "expired") turn.finishPartial();
		audit?.setOutcome(signal?.aborted ? "cancelled" : turn.partial ? "partial" : turn.answered ? "answered" : failure ?? "unanswered");
		return turn.finish();
	} catch (error) {
		audit?.record({ event: "consultation_error", reason: hostPhase });
		audit?.setOutcome(signal?.aborted ? "cancelled" : "failed");
		throw error;
	} finally {
		if (ownsRun) audit?.finish();
	}
}
