import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from "dingtalk-stream";
import type { consult } from "../../agent/consult.ts";
import { CFG, log, type IMAccessSettings } from "../../core/config.ts";
import { authorized, createIMHandler, hasAccessSettings, type ConnectionStatus, type ReplyReceipt } from "../../im/handler.ts";
import { splitReply } from "../../im/parts.ts";
import { CARD_TTL, createIntakeCards, isMenuRequest, menuFallback } from "../../im/intake-cards.ts";
import { createDingCardSender, dingCardData, type DingCardResponse } from "./cards.ts";

type Callback = { headers: { messageId: string }; data: string };
const sendTimeout = 10_000;
const maxSeenMessages = 5000;
const sendOrigin = "https://oapi.dingtalk.com";

export function dingtalkCredentials() {
	const configured = CFG.dingtalk?.client_id;
	const configuredId = typeof configured === "string" ? configured.trim() : "";
	const environmentId = process.env.SHI_DINGTALK_CLIENT_ID?.trim();
	if (configuredId && environmentId && configuredId !== environmentId)
		throw new Error("钉钉环境变量的 Client ID 与 config.json 的 dingtalk.client_id 不一致。");
	const secretSetting = CFG.dingtalk?.client_secret;
	const configuredSecret = typeof secretSetting === "string" ? secretSetting.trim() : "";
	const environmentSecret = process.env.SHI_DINGTALK_CLIENT_SECRET?.trim();
	if (configuredSecret && environmentSecret && configuredSecret !== environmentSecret)
		throw new Error("钉钉环境变量的 Client Secret 与 config.json 的 dingtalk.client_secret 不一致。");
	const clientId = configuredId || environmentId;
	const clientSecret = configuredSecret || environmentSecret;
	if (!hasAccessSettings(CFG.dingtalk) || !clientId || !clientSecret)
		throw new Error("请启用钉钉，配置聊天和用户白名单，并填写 config.json 的 dingtalk.client_id 与 dingtalk.client_secret（或用 SHI_DINGTALK_CLIENT_ID、SHI_DINGTALK_CLIENT_SECRET 环境变量提供）。");
	return { clientId, clientSecret };
}

function timestamp(value: unknown) {
	const time = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	return typeof time === "number" && Number.isSafeInteger(time) && time > 0 ? time : undefined;
}

function parseMessage(data: string) {
	try {
		const message = JSON.parse(data);
		const { msgId, conversationId, senderId, conversationType } = message;
		if (typeof msgId !== "string" || !msgId || typeof conversationId !== "string" || !conversationId ||
			typeof senderId !== "string" || !senderId || !["1", "2"].includes(conversationType) ||
			(conversationType === "2" && message.isInAtList === false)) return;
		const until = timestamp(message.sessionWebhookExpiredTime);
		if (!until || until <= Date.now() || typeof message.sessionWebhook !== "string") return;
		const url = new URL(message.sessionWebhook);
		if (url.origin !== sendOrigin || url.pathname !== "/robot/sendBySession" ||
			url.username || url.password || url.hash || !url.searchParams.get("session")) return;
		return {
			id: msgId, chatId: conversationId, senderId,
			staffId: typeof message.senderStaffId === "string" ? message.senderStaffId : "",
			corpId: typeof message.senderCorpId === "string" ? message.senderCorpId : "",
			internal: !message.chatbotCorpId || message.chatbotCorpId === message.senderCorpId,
			chatType: conversationType === "1" ? "direct" as const : "group" as const,
			text: message.msgtype === "text" && typeof message.text?.content === "string" ? message.text.content : "",
			time: timestamp(message.createAt), url, until,
		};
	} catch { return; }
}

function parseAction(data: string) {
	try {
		const { type, outTrackId, userId, corpId, spaceId, spaceType, content } = JSON.parse(data);
		if (type !== "actionCallback" || typeof outTrackId !== "string" || typeof userId !== "string" ||
			typeof corpId !== "string" || typeof content !== "string") return;
		const params = JSON.parse(content)?.cardPrivateData?.params;
		if (!params || typeof params !== "object" || Array.isArray(params)) return;
		return { outTrackId, userId, corpId, spaceId, spaceType, params };
	} catch { return; }
}

async function replyDingTalk(post: typeof fetch, url: URL, until: number, text: string): Promise<ReplyReceipt> {
	let sent = 0;
	const parts = splitReply(text, 3200);
	for (const part of parts) {
		const remaining = Math.min(sendTimeout, until - Date.now());
		if (remaining <= 0) break;
		try {
			const response = await post(url, {
				method: "POST", redirect: "error", headers: { "content-type": "application/json" },
				body: JSON.stringify({ msgtype: "markdown", markdown: { title: "Shi", text: part.trimEnd() } }),
				signal: AbortSignal.timeout(remaining),
			});
			if (!response.ok || (await response.json())?.errcode !== 0) break;
			sent++;
		} catch { break; }
	}
	return { status: sent === 0 ? "failed" : sent === parts.length ? "sent" : "partial" };
}

type HandlerOptions = {
	accountId: string; settings?: IMAccessSettings; directory?: string; ask?: typeof consult; post?: typeof fetch;
	sendCard?: ReturnType<typeof createDingCardSender>;
};

export function createDingTalkHandlers(ack: (callbackId: string, response: DingCardResponse | null) => void, options: HandlerOptions) {
	const settings = options.settings ?? CFG.dingtalk;
	const post = options.post ?? fetch;
	const handle = createIMHandler({
		platform: "dingtalk", ...options, settings,
		health: "Shi 钉钉会话已连通。公开数据咨询模式。",
		mediaHelp: "请以文字发送咨询问题。",
		emptyMessage: "请以文字发送股票名称或代码和你的问题。",
	});
	const seen = new Map<string, number>();
	const cards = createIntakeCards<NonNullable<ReturnType<typeof parseMessage>>>();
	const acknowledge = (id: string, response: DingCardResponse | null = null) => {
		try { ack(id, response); }
		catch { log("dingtalk", "钉钉回调确认发送失败"); }
	};
	const onMessage = async ({ headers, data }: Callback) => {
		if (!headers.messageId) return;
		const message = parseMessage(data);
		if (!message || !authorized(settings, message.chatId, message.senderId)) { acknowledge(headers.messageId); return; }
		const key = JSON.stringify([message.chatId, message.id]);
		const now = Date.now();
		if ((seen.get(key) ?? 0) > now) { acknowledge(headers.messageId); return; }
		if (seen.size >= maxSeenMessages) {
			for (const [id, until] of seen) if (until <= now) seen.delete(id);
			if (seen.size >= maxSeenMessages) return;
		}
		const { url, until, ...inbound } = message;
		const reply = (text: string) => replyDingTalk(post, url, until, text);
		seen.set(key, until);
		if (isMenuRequest(message.text)) {
			acknowledge(headers.messageId);
			const card = options.sendCard && message.staffId && message.corpId && message.internal &&
				cards.open(message, Math.min(now + CARD_TTL, until - sendTimeout));
			if (card && options.sendCard && await options.sendCard(message, card.id, card.view)) return;
			if (card) {
				cards.remove(card.id);
				log("dingtalk", "咨询卡片投放未确认，已切换至文字菜单");
			}
			await reply(menuFallback);
			return;
		}
		const work = handle({
			...inbound, consultUntil: until - sendTimeout,
			writeProgress: message.staffId && message.corpId && message.internal
				? options.sendCard?.textProgress(message) : undefined,
			reply,
		});
		acknowledge(headers.messageId);
		await work;
	};
	const onCard = async ({ headers, data }: Callback) => {
		if (!headers.messageId) return;
		const action = parseAction(data);
		const update = action && cards.act(action.outTrackId, origin => {
			const group = origin.chatType === "group";
			const spaceType = group ? "IM_GROUP" : "IM_ROBOT";
			const spaceId = group ? origin.chatId : origin.staffId;
			const callbackSpace = String(action.spaceType ?? "").toUpperCase();
			// The client reports the conversation ID and the generic IM space for direct cards.
			return origin.staffId === action.userId && origin.corpId === action.corpId &&
				(!callbackSpace || callbackSpace === "IM" || callbackSpace === spaceType) &&
				(!action.spaceId || action.spaceId === origin.chatId || action.spaceId === spaceId ||
					action.spaceId === `dtv1.card//${spaceType}.${spaceId}`) &&
				authorized(settings, origin.chatId, origin.senderId);
		}, action.params);
		acknowledge(headers.messageId, update ? { cardData: dingCardData(update.view) } : null);
		if (!action || !update?.intake) return;
		const { chatId, senderId, chatType, url, until } = update.origin;
		const { intake } = update;
		const sender = options.sendCard;
		await handle({
			id: `card:${action.outTrackId}:${update.view.revision}`, chatId, senderId, chatType, time: Date.now(), intake,
			text: [intake.subject, intake.question].filter(Boolean).join("\n"), consultUntil: until - sendTimeout,
			writeProgress: sender && cards.progress(action.outTrackId, update.view.revision, view => sender.update(action.outTrackId, view)),
			reply: text => replyDingTalk(post, url, until, text),
		});
	};
	return { onMessage, onCard };
}

export function createDingTalkMessageHandler(ack: (callbackId: string) => void, options: HandlerOptions) {
	return createDingTalkHandlers(ack, options).onMessage;
}

export async function connectDingTalk(onStatus: (status: ConnectionStatus) => void) {
	const credentials = dingtalkCredentials();
	const client = new DWClient({ ...credentials, keepAlive: true });
	// Let the existing process supervisor own reconnects and discard the old socket and timers.
	client.config.autoReconnect = false;
	client.config.subscriptions = [];
	const configuredTemplate = CFG.dingtalk?.card_template_id;
	const template = typeof configuredTemplate === "string" ? configuredTemplate.trim() : "";
	const { onMessage, onCard } = createDingTalkHandlers((id, response) => client.socketCallBackResponse(id, response), {
		accountId: credentials.clientId,
		sendCard: template ? createDingCardSender(credentials, template) : undefined,
	});
	client.registerCallbackListener(TOPIC_ROBOT, event => {
		void onMessage(event).catch(() => log("dingtalk", "处理钉钉消息失败"));
	});
	if (template) client.registerCallbackListener(TOPIC_CARD, event => {
		void onCard(event).catch(() => log("dingtalk", "处理钉钉卡片失败"));
	});
	onStatus("connecting");
	await client.connect();
	if (!client.connected) {
		client.disconnect();
		throw new Error("钉钉 Stream 连接失败，请检查应用凭据及网络。");
	}
	// The Stream gateway registers subscriptions when it issues the WebSocket ticket.
	onStatus("connected");
	const monitor = setInterval(() => {
		if (!client.connected) {
			clearInterval(monitor);
			onStatus("error");
		}
	}, 1000);
	monitor.unref();
	return { disconnect() { clearInterval(monitor); client.disconnect(); } };
}
