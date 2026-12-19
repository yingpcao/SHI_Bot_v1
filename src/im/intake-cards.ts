import { randomUUID } from "node:crypto";
import { INTAKE_TOPICS, MENU_GROUPS, MORE_TOPICS, isIntakeTopic, type ConsultationIntake, type IntakeTopic } from "../agent/intake.ts";
import { leaveHint, type ProgressCopy, type ProgressWriter } from "./progress.ts";

export const CARD_TTL = 15 * 60_000;
export const SUBJECT_LIMIT = 80;
export const QUESTION_LIMIT = 400;
export const menuTitle = "Shi · 股价变了，价值呢？";
export const menuHint = "聊聊你最惦记的那只股。";
export const moreTitle = "更多问题";
export const menuFallback = MENU_GROUPS.map(group => group.title + " · " +
	group.topics.map(key => INTAKE_TOPICS[key].label).join("  /  ")).join("\n\n") +
	"\n\n挑战我的判断 · 说说你看好或看空的理由" +
	"\n\n" + moreTitle + " · " + MORE_TOPICS.map(key => INTAKE_TOPICS[key].button).join("、") +
	"\n\n直接发名称和问题，例如「腾讯控股现在贵不贵？」";

export function isMenuRequest(text: string) {
	return /^(?:\/menu|咨询菜单|菜单)$/i.test(text.trim());
}

type Stage = { step: "menu" | "more"; reuse?: string } | { step: "expired" } |
	{ step: "form"; topic: IntakeTopic; fromMore?: boolean; reuse?: string } |
	{ step: "submitted"; topic: IntakeTopic; reuse?: string; progress?: ProgressCopy };
export type CardView = Stage & { revision: number; error?: string };
type CardAction = { move?: unknown; revision?: unknown; topic?: unknown; subject?: unknown; question?: unknown };

export function cardCopy(view: CardView) {
	switch (view.step) {
		case "menu": return view.reuse
			? { title: "继续问 · " + view.reuse, hint: "点选直接提交，挑战判断除外" }
			: { title: menuTitle, hint: menuHint };
		case "more": return view.reuse
			? { title: moreTitle + " · " + view.reuse, hint: "点选直接提交" }
			: { title: moreTitle, hint: "你还想了解什么？" };
		case "expired": return { title: "卡片已过期", hint: "发送「菜单」打开新卡片。" };
		case "form": {
			const topic = INTAKE_TOPICS[view.topic];
			return { title: topic.label, hint: view.reuse ? "继续问 " + view.reuse + "，可补充你的判断" : topic.hint };
		}
		case "submitted": {
			const { title, hint } = view.progress ?? { title: "已收到 · " + INTAKE_TOPICS[view.topic].button,
				hint: leaveHint };
			// The narrow template allows three lines. Keep the final line for elapsed time.
			const subject = view.reuse && [...view.reuse].length <= 11 ? view.reuse + "\n" : "";
			return { title, hint: subject + hint };
		}
	}
}

function readFields(action: CardAction): Omit<ConsultationIntake, "topic"> | string {
	const subject = typeof action.subject === "string" ? action.subject.trim() : "";
	if (!subject) return "请填写名称或代码，例如 600519。";
	if (subject.length > SUBJECT_LIMIT || /[\u0000-\u001f\u007f]/.test(subject)) return `名称或代码请用一行填写，最多 ${SUBJECT_LIMIT} 字。`;
	const question = typeof action.question === "string" ? action.question.trim() : "";
	if (question.length > QUESTION_LIMIT || question.includes("\0")) return `补充问题最多 ${QUESTION_LIMIT} 字。`;
	return { subject, ...(question ? { question } : {}) };
}

export function createIntakeCards<Origin extends { chatType: "direct" | "group" }>() {
	const cards = new Map<string, { origin: Origin; view: CardView; until: number; writing?: Promise<void> }>();
	return {
		open(origin: Origin, until = Date.now() + CARD_TTL) {
			const now = Date.now();
			if (cards.size >= 2000) {
				for (const [id, card] of cards) if (card.until <= now) cards.delete(id);
				if (cards.size >= 2000) return;
			}
			if (until <= now) return;
			const id = randomUUID();
			const view: CardView = { step: "menu", revision: 0 };
			cards.set(id, { origin, view, until });
			return { id, view };
		},
		remove(id: string) { cards.delete(id); },
		progress(id: string, revision: number, write: (view: CardView) => Promise<void>): ProgressWriter {
			return async progress => {
				const card = cards.get(id);
				if (!card || card.view.step !== "submitted" || card.view.revision !== revision) return;
				card.view = { ...card.view, progress };
				// Keep callback replays current. If "again" wins a race against an in-flight
				// platform update, restore the newest view instead of reviving the previous answer.
				async function flush(current: NonNullable<typeof card>) {
					let sent: CardView;
					do {
						sent = current.view;
						await write(sent);
					} while (current.view !== sent && cards.get(id) === current);
				}
				card.writing ??= flush(card).finally(() => { card.writing = undefined; });
				await card.writing;
			};
		},
		act(id: string, matches: (origin: Origin) => boolean, action: CardAction):
			{ origin: Origin; view: CardView; intake?: ConsultationIntake } | undefined {
			const card = cards.get(id);
			if (!card || !matches(card.origin)) return;
			const { origin, until, view } = card;
			const transition = (stage: Stage, error?: string) => {
				card.view = { ...stage, revision: view.revision + 1, ...(error ? { error } : {}) };
				return { origin, view: card.view };
			};
			if (view.step === "expired") return { origin, view };
			if (until <= Date.now()) return transition({ step: "expired" });
			if (action.revision !== view.revision && action.revision !== String(view.revision)) return { origin, view };
			if (view.step === "submitted" && view.reuse && action.move === "again")
				return transition({ step: "menu", reuse: view.reuse });
			if (view.step === "menu" && action.move === "more")
				return transition({ step: "more", reuse: view.reuse });
			if (view.step === "more" && action.move === "back")
				return transition({ step: "menu", reuse: view.reuse });
			// Published V3 templates also send lookup topics directly from the main menu.
			if ((view.step === "menu" || view.step === "more") && action.move === "choose" && isIntakeTopic(action.topic)) {
				// V4 still links to the old “为什么涨跌” action on its second page.
				if (view.step === "more" && action.topic !== "drawdown" && !MORE_TOPICS.some(key => key === action.topic)) return { origin, view };
				if (!view.reuse || action.topic === "challenge")
					return transition({ step: "form", topic: action.topic, fromMore: view.step === "more", reuse: view.reuse });
				const intake = { topic: action.topic, subject: view.reuse };
				return { ...transition({ step: "submitted", topic: intake.topic, reuse: view.reuse }), intake };
			}
			if (view.step === "form" && action.move === "back")
				return transition({ step: view.fromMore ? "more" : "menu", reuse: view.reuse });
			if (view.step === "form" && action.move === "submit") {
				const fields = readFields(view.reuse && !action.subject ? { ...action, subject: view.reuse } : action);
				if (typeof fields === "string") return { origin, view: { ...view, error: fields } };
				const intake = { topic: view.topic, ...fields };
				// Never echo form input to a group or reuse a free-form question as a security.
				const reuse = origin.chatType === "direct" && /^[\p{L}\d.()（）· &-]{1,18}$/u.test(fields.subject)
					? fields.subject : undefined;
				return { ...transition({ step: "submitted", topic: view.topic, reuse }), intake };
			}
			return { origin, view };
		},
	};
}
