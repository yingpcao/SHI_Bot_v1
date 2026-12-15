import type { ProgressWriter } from "../../im/progress.ts";
import type { FeishuClient } from "./feishu-client.ts";

export function feishuTextProgress(
	client: Pick<FeishuClient, "sendMessage" | "updateMessage">,
	chatId: string,
	messageId: string,
): ProgressWriter {
	let cardId: string | undefined;
	return async copy => {
		const text = `**${copy.title}**\n${copy.hint}`;
		if (cardId) return client.updateMessage(cardId, text);
		cardId = await client.sendMessage(chatId, text, messageId);
		if (!cardId) throw new Error("飞书未返回状态卡消息编号");
	};
}
