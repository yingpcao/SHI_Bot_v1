import { createHash } from "node:crypto";
import { join } from "node:path";
import { consult, type ConsultRequest, type PriorTurn } from "../agent/consult.ts";
import { STATE, log, type IMAccessSettings } from "../core/config.ts";
import { startConsultRun } from "../core/consult-runs.ts";
import { loadJson, saveJson } from "../core/storage.ts";
import { trackProgress, type ProgressWriter } from "./progress.ts";

export type IMPlatform = "feishu" | "dingtalk";
export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";
export type ReplyReceipt = { status: "sent" | "partial" | "failed"; ids?: string[] };
type Attachments = Pick<ConsultRequest, "images" | "attachments"> & { skipped: number };

export interface IMMessage {
	id: string;
	chatId: string;
	senderId: string;
	chatType: "direct" | "group";
	text: string;
	intake?: ConsultRequest["intake"];
	time?: number;
	replyToId?: string;
	consultUntil?: number;
	loadAttachments?(): Promise<Attachments>;
	writeProgress?: ProgressWriter;
	reply(text: string): Promise<ReplyReceipt>;
}

interface HandlerOptions {
	platform: IMPlatform;
	accountId: string;
	settings?: IMAccessSettings;
	health: string;
	mediaHelp: string;
	emptyMessage: string;
	directory?: string;
	storageScope?(chatId: string, senderId: string): string | undefined;
	ask?: typeof consult;
}

type SavedTurn = PriorTurn & { ids: string[]; at: number };
const recent = 48 * 3600_000;
const help = "发送股票名称或代码和你的问题即可咨询。发送 /menu 打开咨询菜单，/consult <问题> 进入深度分析，/health 查看服务状态。\n\n";
const expired = "本轮等待时间过长，请重新发送问题。";

export function authorized(settings: IMAccessSettings | undefined, chat: string, sender: string) {
	return Boolean(chat && sender && settings?.enabled === true &&
		Array.isArray(settings.allowed_chats) && settings.allowed_chats.includes(chat) &&
		Array.isArray(settings.allowed_users) && settings.allowed_users.includes(sender));
}

export function hasAccessSettings(settings: IMAccessSettings | undefined) {
	return settings?.enabled === true && [settings.allowed_chats, settings.allowed_users].every(ids =>
		Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === "string" && id.trim()));
}

export function scopeKey(ids: string[]) {
	return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

export function createIMHandler(options: HandlerOptions) {
	const pending = new Map<string, Promise<void>>();
	const ask = options.ask ?? consult;
	const { platform, accountId } = options;
	const directory = options.directory ?? join(STATE, "sessions", platform);
	return (message: IMMessage): Promise<void> => {
		const { id, chatId, senderId, replyToId, consultUntil } = message;
		if (!authorized(options.settings, chatId, senderId)) return Promise.resolve();
		const key = scopeKey([platform, accountId, chatId, senderId]);
		const scope = options.storageScope?.(chatId, senderId) ?? key;
		const before = pending.get(key);
		const text = message.text.trim();
		const intake = message.intake;
		const deep = !intake && /^\/consult(?:\s|$)/i.test(text);
		const userText = deep ? text.replace(/^\/consult(?:\s+|$)/i, "").trim() : text;
		const helpCommand = !intake && (deep ? !userText && !message.loadAttachments : /^\/[a-z]+(?:\s|$)/i.test(text));
		const isConsult = !helpCommand && Boolean(userText || message.loadAttachments);
		const progress = isConsult && message.writeProgress
			? trackProgress(platform, message.writeProgress, Boolean(before), intake?.topic) : undefined;
		const audit = isConsult ? startConsultRun(platform, deep, id, progress?.observe) : null;
		if (intake) audit?.record({ event: "intake_submitted", topic: intake.topic });
		let finalUpdate: Promise<void> | undefined;
		const handle = async () => {
			if (audit) audit.record({ event: "dequeued" });
			else progress?.observe({ event: "dequeued" });
			let answered = false;
			const delivery: { attempted: boolean; status: ReplyReceipt["status"] } = { attempted: false, status: "failed" };
			const send = async (text: string) => {
				progress?.stop();
				delivery.attempted = true;
				audit?.record({ event: "delivery_start" });
				const receipt = await message.reply(text);
				delivery.status = receipt.status;
				if (receipt.status !== "sent") log(platform, receipt.status === "partial" ? "回复仅发送了部分内容" : "回复发送未确认");
				return receipt;
			};
			try {
				if (consultUntil !== undefined && Date.now() >= consultUntil) { audit?.setOutcome("expired"); await send(expired); return; }
				if (!intake && /^\/health$/i.test(text)) { await send(options.health); return; }
				if (helpCommand) {
					await send(help + options.mediaHelp);
					return;
				}
				const { images, attachments, skipped } = await message.loadAttachments?.() ?? { skipped: 0 };
				if (message.loadAttachments) audit?.record({ event: "attachments_read", images: images?.length ?? 0, documents: attachments?.length ?? 0, skipped });
				if (!userText && !images?.length && !attachments?.length) { audit?.setOutcome("empty"); await send(options.emptyMessage); return; }
				if (consultUntil !== undefined && Date.now() >= consultUntil) { audit?.setOutcome("expired"); await send(expired); return; }
				const path = join(directory, scope + ".json");
				const turns = loadJson<SavedTurn[]>(path, []);
				const prior = intake ? undefined : replyToId ? turns.find(turn => turn.ids.includes(replyToId)) :
					message.chatType === "direct" ? turns.find(turn => Date.now() - turn.at < recent) : undefined;
				const request: ConsultRequest = {
					text: userText || "请根据本轮资料说明能核实的信息。", messageId: id, scope, time: message.time, deep,
					intake, images, attachments, prior: prior && { codes: prior.codes, user: prior.user, answer: prior.answer,
						subjectName: prior.subjectName, pendingSubject: prior.pendingSubject },
				};
				const response = await ask(request, { deadline: consultUntil, run: audit, baseline: "auto" });
				answered = response.answered;
				audit?.setOutcome(response.partial ? "partial" : response.answered ? "answered" : "unanswered");
				const receipt = await send(response.text + (skipped ? "\n\n部分附件无法读取。" : ""));
				if (!response.answered || receipt.status !== "sent") return;
				try {
					response.commit();
					saveJson(path, [{ ids: receipt.ids ?? [], at: Date.now(), codes: response.codes, user: userText.slice(0, 1800),
						answer: response.text.slice(0, 5400), subjectName: response.subjectName,
						pendingSubject: response.pendingSubject?.slice(0, 1800) }, ...turns].slice(0, 35));
				} catch {
					audit?.record({ event: "state_save_failed" });
					log(platform, "已发送回复，保存会话引用失败");
				}
			} catch {
				audit?.setOutcome("failed");
				log(platform, "处理 IM 咨询失败");
				if (!delivery.attempted) await send("这次咨询处理失败，请稍后重试。");
			} finally {
				audit?.finish(!delivery.attempted ? "not_attempted" : delivery.status === "sent" ? "delivered" : delivery.status);
				// A slow status update must not hold the next question in the user's queue.
				finalUpdate = progress?.finish(delivery.status, answered);
			}
		};
		const next = (before ?? Promise.resolve()).catch(() => {}).then(handle);
		pending.set(key, next);
		const release = () => { if (pending.get(key) === next) pending.delete(key); };
		void next.then(release, release);
		return next.then(() => finalUpdate);
	};
}
