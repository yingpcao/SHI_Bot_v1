import { INTAKE_TOPICS, MENU_GROUPS, type IntakeTopic } from "../../agent/intake.ts";
import { cardCopy, QUESTION_LIMIT, SUBJECT_LIMIT, type CardView } from "../../im/intake-cards.ts";

const plain = (content: string) => ({ tag: "plain_text", content });
const markdown = (content: string) => ({ tag: "markdown", content });

export function buildIntakeCard(id: string, view: CardView) {
	const button = (label: string, move: string, topic?: IntakeTopic) => ({
		tag: "button", text: plain(label), type: move === "submit" ? "primary_filled" : "default", width: "fill",
		behaviors: [{ type: "callback", value: { card: id, move, revision: view.revision, ...(topic ? { topic } : {}) } }],
	});
	const { title, hint } = cardCopy(view);
	const elements: Record<string, unknown>[] = [{ tag: "div", text: plain(hint) }];
	const topic = "topic" in view ? INTAKE_TOPICS[view.topic] : undefined;
	if (view.step === "menu") {
		for (const group of MENU_GROUPS) {
			elements.push(markdown("**" + group.title + "**"));
			for (let i = 0; i < group.topics.length; i += 2) {
				elements.push({ tag: "column_set", horizontal_spacing: "8px", columns: group.topics.slice(i, i + 2).map(key => ({
					tag: "column", width: "weighted", weight: 1, elements: [button(INTAKE_TOPICS[key].button, "choose", key)],
				})) });
			}
		}
	} else if (view.step === "form" && topic) {
		elements.push({ tag: "form", name: "consultation", elements: [
			markdown("**股票 / ETF 名称或代码**"),
			{ tag: "input", name: "subject", placeholder: plain(topic.example), required: true, max_length: SUBJECT_LIMIT, width: "fill" },
			{ tag: "input", name: "question", placeholder: plain("选填 · " + topic.focus), max_length: QUESTION_LIMIT, width: "fill" },
			{ ...button(topic.submit, "submit"), name: "submit", form_action_type: "submit" },
		] }, button("返回", "back"));
	} else if (view.step === "submitted" && view.reuse) {
		elements.push(button("再问这只", "again"));
	}
	const state = view.step === "submitted" ? view.progress?.state : undefined;
	return {
		schema: "2.0", config: { update_multi: true, enable_forward: false },
		header: { title: plain(title), template: state === "done" ? "green" : state === "warning" ? "orange" : "blue" },
		body: { elements },
	};
}

export type FeishuCardEvent = {
	operator?: { open_id?: string };
	context?: { open_chat_id?: string; open_message_id?: string };
	action?: {
		value?: { card?: unknown; move?: unknown; topic?: unknown; revision?: unknown };
		form_value?: { subject?: unknown; question?: unknown };
	};
};

export type FeishuCardResponse = {
	card?: { type: "raw"; data: ReturnType<typeof buildIntakeCard> };
	toast?: { type: "warning"; content: string };
};
