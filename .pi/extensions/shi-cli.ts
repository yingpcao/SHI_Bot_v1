import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { consult, type PriorTurn } from "../../src/agent/consult.ts";
import { log } from "../../src/core/config.ts";
import { startConsultRun, type ConsultRun } from "../../src/core/consult-runs.ts";

const provider = "shi";
const modelId = "consultation";
const api = "shi-consultation";
const savedTurn = "shi-confirmed-turn";
const idleStatus = "Shi · /consult 深度分析";
const usage = "输入股票名称或代码和你的问题，或使用 /consult <问题> 进入深度分析。";
const unavailable = "本次咨询无法完成。可用 npm run doctor 检查模型和行情配置。";
const entryHint = "输入 /consult <问题> 进入 Shi 深度分析，或用 npm run shi 直接启动顾问终端。";
const deepPrefix = /^\/consult(?:\s+|$)/i;
const toolStatus: Record<string, string> = {
	tunmeng_resolve_subject: "核对标的",
	tunmeng_sector_profile: "核对行业与概念",
	tunmeng_market_search: "核对标的",
	tunmeng_submit: "校验答复",
	tunmeng_calculate: "复算指标",
	tunmeng_consultation_notes: "核对会话资料",
};

function isShiModel(model: ExtensionContext["model"]): boolean {
	return model?.provider === provider && model.id === modelId;
}

function previousAnswer(ctx: ExtensionContext): PriorTurn | undefined {
	for (const entry of ctx.sessionManager.getBranch().reverse()) {
		if (entry.type !== "custom" || entry.customType !== savedTurn) continue;
		const data = entry.data as PriorTurn | undefined;
		if (typeof data?.answer === "string" && typeof data.user === "string" &&
			Array.isArray(data.codes) && data.codes.every(code => typeof code === "string")) return data;
	}
}

export default function shiCli(pi: ExtensionAPI) {
	let session: ExtensionContext | undefined;
	type VerifiedAnswer = { prior: PriorTurn; commit(): void };
	let delivery: { id: string; audit: ConsultRun | null; verified?: VerifiedAnswer } | undefined;

	pi.registerProvider(provider, {
		api, apiKey: "shi-local", baseUrl: "http://127.0.0.1",
		models: [{
			id: modelId, name: "Shi 股票顾问", input: ["text", "image"], reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 8192,
		}],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const responseId = randomUUID();
			const message: AssistantMessage = {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				responseId, timestamp: Date.now(), stopReason: "stop", content: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
			const ctx = session;
			const signal = options?.signal;
			delivery?.audit?.finish();
			delivery = undefined;
			stream.push({ type: "start", partial: message });

			const respond = async () => {
				let answer = unavailable;
				let ticker: ReturnType<typeof setInterval> | undefined;
				let audit: ConsultRun | null = null;
				let verified: VerifiedAnswer | undefined;
				try {
					const after = context.messages.findLastIndex(item => item.role === "assistant") + 1;
					const inputs = context.messages.slice(after).filter(item => item.role === "user");
					const text: string[] = [];
					const images: ImageContent[] = [];
					let deep = false;
					for (const user of inputs) {
						const parts = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
						const question = parts.filter(part => part.type === "text").map(part => part.text).join("\n").trim();
						deep ||= deepPrefix.test(question);
						text.push(question.replace(deepPrefix, "").trim());
						images.push(...parts.filter(part => part.type === "image"));
					}
					const question = text.filter(Boolean).join("\n") || (images.length ? "请根据本轮图片说明能核实的信息。" : "");
					if (ctx && question && !signal?.aborted) {
						audit = startConsultRun("terminal", deep);
						const started = performance.now();
						let phase = "准备咨询";
						const showProgress = () => {
							if (ctx !== session || signal?.aborted) return;
							const elapsed = Math.floor((performance.now() - started) / 1000);
							ctx.ui.setStatus("shi", `Shi · ${phase} · 已等待 ${elapsed} 秒 · Esc 取消`);
						};
						showProgress();
						ticker = setInterval(showProgress, 1000).unref();
						const scope = "terminal:" + ctx.sessionManager.getSessionId();
						const result = await consult({
							text: question, scope, prior: previousAnswer(ctx), deep, images: images.length ? images : undefined,
							time: inputs.at(-1)?.timestamp,
						}, { signal, run: audit, baseline: "auto", onEvent(event) {
							if (event.type === "turn_start") phase = "模型分析";
							else if (event.type === "tool_execution_start") phase = toolStatus[event.toolName] ?? "查询 WeStock";
							else if (event.type === "auto_retry_start") phase = "重试模型连接";
							else return;
							showProgress();
						} });
						answer = result.text;
						if (result.answered && !signal?.aborted && ctx === session) {
							verified = { prior: { user: question, codes: result.codes, answer, subjectName: result.subjectName,
								pendingSubject: result.pendingSubject }, commit: result.commit };
						}
					} else if (!question) answer = usage;
				} catch {
					audit?.setOutcome(signal?.aborted ? "cancelled" : "failed");
					if (!signal?.aborted) log("terminal", "终端咨询启动失败");
				} finally {
					if (ticker !== undefined) {
						clearInterval(ticker);
						if (ctx === session) ctx?.ui.setStatus("shi", idleStatus);
					}
				}

				if (signal?.aborted || ctx !== session) {
					audit?.setOutcome("cancelled");
					audit?.finish();
					message.stopReason = "aborted";
					message.errorMessage = "已取消本轮咨询。";
					stream.push({ type: "error", reason: "aborted", error: message });
					return;
				}
				if (audit || verified) delivery = { id: responseId, audit, verified };
				audit?.record({ event: "delivery_start" });
				const block = { type: "text" as const, text: "" };
				message.content.push(block);
				stream.push({ type: "text_start", contentIndex: 0, partial: message });
				block.text = answer;
				stream.push({ type: "text_delta", contentIndex: 0, delta: answer, partial: message });
				stream.push({ type: "text_end", contentIndex: 0, content: answer, partial: message });
				stream.push({ type: "done", reason: "stop", message });
			};
			void respond();
			return stream;
		},
	});

	pi.on("session_start", (_event, ctx) => {
		session = ctx;
		ctx.ui.setStatus("shi", idleStatus);
	});
	pi.on("session_shutdown", () => { session = undefined; delivery?.audit?.finish(); delivery = undefined; });
	pi.on("session_before_compact", () => ({ cancel: true }));
	pi.on("turn_end", ({ message, entries, outcome }) => {
		if (message.role !== "assistant" || message.provider !== provider) return;
		const completed = delivery;
		if (!completed || completed.id !== message.responseId) return;
		delivery = undefined;
		if (outcome !== "completed" || message.stopReason !== "stop") { completed.audit?.finish(); return; }
		try {
			if (!completed.verified) return;
			try { completed.verified.commit(); }
			catch {
				completed.audit?.record({ event: "state_save_failed" });
				log("terminal", "已显示答复，保存咨询笔记失败");
			}
			return { entries: [...entries, { type: "custom", customType: savedTurn, data: completed.verified.prior }] };
		} finally { completed.audit?.finish("delivered"); }
	});

	pi.on("input", (event, ctx) => {
		if (!isShiModel(ctx.model)) {
			ctx.ui.notify(entryHint, "info");
			return { action: "handled" };
		}
		const text = event.text.trim();
		if ((/^\/[a-z][\w:-]*(?:\s|$)/i.test(text) && !deepPrefix.test(text)) || (!text && !event.images?.length)) {
			ctx.ui.notify(usage, "info");
			return { action: "handled" };
		}
		return { action: "continue" };
	});
	pi.registerCommand("consult", {
		description: "深度拆解当前投资问题",
		async handler(text, ctx) {
			const question = text.trim();
			if (!question) { ctx.ui.notify(usage, "info"); return; }
			try {
				if (!isShiModel(ctx.model)) {
					if (!ctx.isIdle()) { ctx.ui.notify("当前回合仍在运行，请结束后再使用 /consult。", "info"); return; }
					const model = ctx.modelRegistry.find(provider, modelId);
					if (!model || !await pi.setModel(model)) {
						ctx.ui.notify("当前 Pi 会话无法启用 shi/consultation。请用 npm run shi 启动顾问终端。", "warning");
						return;
					}
				}
				pi.sendUserMessage("/consult " + question, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			}
			catch { ctx.ui.notify(unavailable, "error"); }
		},
	});
	pi.registerCommand("cancel", {
		description: "取消正在进行的咨询",
		async handler(_args, ctx) { ctx.abort(); },
	});
	pi.on("user_bash", () => ({ result: { output: usage, exitCode: 1, cancelled: false, truncated: false } }));
}
