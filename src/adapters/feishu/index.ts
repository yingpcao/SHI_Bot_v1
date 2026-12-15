import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { CFG, STATE, log, type FeishuSettings } from "../../core/config.ts";
import { Lock, saveJson } from "../../core/storage.ts";
import type { consult, ConsultRequest } from "../../agent/consult.ts";
import { authorized, createIMHandler, hasAccessSettings, scopeKey, type ConnectionStatus, type ReplyReceipt } from "../../im/handler.ts";
import { createIntakeCards, isMenuRequest, menuFallback } from "../../im/intake-cards.ts";
import { splitReply } from "../../im/parts.ts";
import { FeishuClient, type InboundResource } from "./feishu-client.ts";
import { feishuTextProgress } from "./progress.ts";
import { buildIntakeCard, type FeishuCardEvent, type FeishuCardResponse } from "./cards.ts";

type MessageClient = Pick<FeishuClient, "downloadResource" | "sendMessage" | "updateMessage"> & Partial<Pick<FeishuClient, "sendCard" | "updateCard">>;
type Inbound = Parameters<Parameters<FeishuClient["setOnMessage"]>[0]>;

export function feishuCredentials() {
	const appId = process.env.SHI_FEISHU_APP_ID?.trim();
	const appSecret = process.env.SHI_FEISHU_APP_SECRET?.trim();
	if (!hasAccessSettings(CFG.feishu) || !appId || !appSecret)
		throw new Error("请启用飞书，配置聊天和用户白名单，并设置 SHI_FEISHU_APP_ID、SHI_FEISHU_APP_SECRET。");
	return { appId, appSecret, domain: CFG.feishu?.domain };
}

async function attachments(client: MessageClient, messageId: string, resources: InboundResource[]) {
	const images: NonNullable<ConsultRequest["images"]> = [];
	const documents: NonNullable<ConsultRequest["attachments"]> = [];
	let skipped = 0;
	for (const item of resources.slice(0, 5)) {
		const image = item.type === "image" && images.length < 3;
		const markdown = item.type === "file" && /\.md$/i.test(item.fileName ?? "") && documents.length < 2;
		if (!image && !markdown) { skipped++; continue; }
		const file = await client.downloadResource(messageId, item.fileKey, image ? "image" : "file", item.fileName);
		if (!file) { skipped++; continue; }
		try {
			const size = (await fs.stat(file)).size;
			if (!size || size > (image ? 6_000_000 : 64_000)) { skipped++; continue; }
			const data = await fs.readFile(file);
			if (markdown) {
				const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
				if (!text.trim() || text.includes("\0")) { skipped++; continue; }
				documents.push({ name: basename(item.fileName!), text });
				continue;
			}
			const head = data.subarray(0, 12);
			const mimeType = head[0] === 0xff && head[1] === 0xd8 ? "image/jpeg" :
				head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? "image/png" :
				head.subarray(0, 4).toString() === "GIF8" ? "image/gif" :
				head.subarray(0, 4).toString() === "RIFF" && head.subarray(8, 12).toString() === "WEBP" ? "image/webp" : undefined;
			if (mimeType) images.push({ type: "image", data: data.toString("base64"), mimeType });
			else skipped++;
		} catch { skipped++; }
		finally { await fs.rm(file, { force: true }).catch(() => {}); }
	}
	return { images, attachments: documents, skipped: skipped + Math.max(0, resources.length - 5) };
}

/** Bind the old Feishu namespace to the first account that uses it in this workspace. */
function ownsLegacySessions(directory: string, accountId: string) {
	const file = join(directory, "legacy-account.json");
	const lock = new Lock("legacy-account", directory);
	lock.acquire();
	try {
		try { return JSON.parse(readFileSync(file, "utf8")).accountId === accountId; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			saveJson(file, { accountId });
			return true;
		}
	} finally { lock.release(); }
}

async function replyFeishu(client: MessageClient, chatId: string, messageId: string, text: string): Promise<ReplyReceipt> {
	const ids: string[] = [];
	for (const part of splitReply(text, 3200)) {
		let id: string | undefined;
		try { id = await client.sendMessage(chatId, part.trimEnd(), messageId); }
		catch { /* A send with no confirmed result must not be retried automatically. */ }
		if (!id) return { status: ids.length ? "partial" : "failed", ids };
		ids.push(id);
	}
	return { status: ids.length ? "sent" : "failed", ids };
}

type HandlerOptions = {
	accountId: string; ask?: typeof consult; settings?: FeishuSettings; directory?: string;
};

export function createFeishuHandlers(client: MessageClient, options: HandlerOptions) {
	const directory = options.directory ?? join(STATE, "sessions", "feishu");
	const settings = options.settings ?? CFG.feishu;
	let legacyOwner: boolean | undefined;
	const handle = createIMHandler({
		platform: "feishu", ...options, settings, directory,
		storageScope(chat, sender) {
			legacyOwner ??= ownsLegacySessions(directory, options.accountId);
			return legacyOwner ? scopeKey([chat, sender]) : undefined;
		},
		health: "Shi 飞书会话已连通。公开数据咨询模式。",
		mediaHelp: "支持文字、图片和 UTF-8 Markdown 资料。",
		emptyMessage: "这条消息没有可读取的咨询内容。请补充文字，或发送图片、UTF-8 Markdown 资料。",
	});
	type CardOrigin = { chatId: string; sender: string; chatType: "direct" | "group"; cardMessageId?: string };
	const cards = createIntakeCards<CardOrigin>();
	const onMessage = async (...args: Inbound) => {
		const [chatId, messageId, original, chatType, resources, sender, parentId, messageTime] = args;
		const type = chatType === "p2p" ? "direct" : "group";
		if (isMenuRequest(original)) {
			if (!authorized(settings, chatId, sender)) return;
			const origin: CardOrigin = { chatId, sender, chatType: type };
			const card = client.sendCard && cards.open(origin);
			if (card && client.sendCard) {
				try { origin.cardMessageId = await client.sendCard(chatId, buildIntakeCard(card.id, card.view), messageId); }
				catch { log("feishu", "咨询卡片投放失败，已切换至文字菜单"); }
				if (origin.cardMessageId) return;
				cards.remove(card.id);
			}
			await replyFeishu(client, chatId, messageId, menuFallback);
			return;
		}
		return handle({
			id: messageId, chatId, senderId: sender, chatType: type,
			text: /^\[(图片|文件:.*|语音消息|视频)\]$/.test(original.trim()) ? "" : original,
			time: messageTime, replyToId: parentId,
			loadAttachments: resources.length ? () => attachments(client, messageId, resources) : undefined,
			writeProgress: feishuTextProgress(client, chatId, messageId),
			reply: text => replyFeishu(client, chatId, messageId, text),
		});
	};
	const onCard = (event: FeishuCardEvent): FeishuCardResponse | undefined => {
		const value = event.action?.value;
		if (typeof value?.card !== "string") return;
		const senderId = event.operator?.open_id;
		const chatId = event.context?.open_chat_id;
		const messageId = event.context?.open_message_id;
		const warn = (content: string): FeishuCardResponse => ({ toast: { type: "warning", content } });
		if (!chatId || !senderId || !messageId || !authorized(settings, chatId, senderId)) return warn("请在授权会话中打开咨询菜单。");
		const update = cards.act(value.card, origin => origin.chatId === chatId && origin.sender === senderId &&
			(!origin.cardMessageId || origin.cardMessageId === messageId), {
			...value, subject: event.action?.form_value?.subject, question: event.action?.form_value?.question,
		});
		if (!update) return warn("请发 /menu 打开你自己的咨询卡片。");
		if (update.view.error) return warn(update.view.error);
		const { intake } = update;
		if (intake) {
			const cardId = value.card;
			const submissionId = `card:${cardId}:${update.view.revision}`;
			const writeProgress = client.updateCard && cards.progress(cardId, update.view.revision,
				view => client.updateCard!(messageId, buildIntakeCard(cardId, view)));
			const time = Date.now();
			setImmediate(() => {
				void Promise.resolve().then(() => handle({
					id: submissionId, chatId, senderId, chatType: update.origin.chatType, time, intake, writeProgress,
					text: [intake.subject, intake.question].filter(Boolean).join("\n"),
					reply: text => replyFeishu(client, chatId, messageId, text),
				})).catch(() => log("feishu", "处理飞书卡片失败"));
			});
		}
		return { card: { type: "raw", data: buildIntakeCard(value.card, update.view) } };
	};
	return { onMessage, onCard };
}

export function createFeishuMessageHandler(client: MessageClient, options: HandlerOptions) {
	return createFeishuHandlers(client, options).onMessage;
}

export async function connectFeishu(onStatus: (status: ConnectionStatus) => void) {
	const settings = feishuCredentials();
	const client = new FeishuClient(settings);
	client.setOnStatusChange(onStatus);
	const { onMessage, onCard } = createFeishuHandlers(client, { accountId: (settings.domain ?? "feishu") + ":" + settings.appId });
	client.setOnMessage((...args) => { void onMessage(...args).catch(() => log("feishu", "处理飞书消息失败")); });
	client.setOnCardAction(onCard);
	await client.connect();
	return client;
}
