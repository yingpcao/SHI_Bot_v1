import { randomUUID } from "node:crypto";
import { INTAKE_TOPICS } from "../../agent/intake.ts";
import { log } from "../../core/config.ts";
import { cardCopy, type CardView } from "../../im/intake-cards.ts";
import type { ProgressCopy, ProgressWriter } from "../../im/progress.ts";

type CardTarget = { chatId: string; chatType: "direct" | "group"; staffId: string };
type CardData = { cardParamMap: Record<string, string> };
export type DingCardResponse = { cardData: CardData };

export function dingCardData(view: CardView | ProgressCopy): CardData {
	// A plain-text question uses the template's non-interactive receipt layout.
	if (!("step" in view)) return { cardParamMap: {
		shi_step: "submitted", shi_revision: "0", shi_title: view.title, shi_hint: view.hint, shi_again: "0",
		shi_subject_example: "", shi_question_example: "", shi_submit: "", shi_error: "",
	} };
	const topic = "topic" in view ? INTAKE_TOPICS[view.topic] : undefined;
	const { title, hint } = cardCopy(view);
	return { cardParamMap: {
		shi_step: view.step, shi_revision: String(view.revision), shi_title: title,
		shi_hint: hint, shi_subject_example: (view.step === "form" && view.reuse) || topic?.example || "",
		shi_question_example: topic ? "选填 · " + topic.focus : "",
		shi_submit: topic?.submit ?? "提交", shi_again: view.step === "submitted" && view.reuse ? "1" : "0",
		shi_error: view.error ?? "",
	} };
}

const api = "https://api.dingtalk.com";
const writeTimeout = 10_000;

export function createDingCardSender(credentials: { clientId: string; clientSecret: string }, template: string, post = fetch) {
	let token: { value: string; until: number } | undefined;
	let refresh: Promise<string | undefined> | undefined;
	async function request(path: string, body: object, accessToken?: string, method = "POST") {
		return post(api + path, {
			method, redirect: "error", signal: AbortSignal.timeout(method === "PUT" ? 4000 : writeTimeout),
			headers: { "content-type": "application/json", ...(accessToken ? { "x-acs-dingtalk-access-token": accessToken } : {}) },
			body: JSON.stringify(body),
		});
	}
	async function getToken() {
		if (token && token.until > Date.now()) return token.value;
		refresh ??= (async () => {
			const response = await request("/v1.0/oauth2/accessToken", { appKey: credentials.clientId, appSecret: credentials.clientSecret });
			if (!response.ok) { log("dingtalk", `卡片应用凭证请求失败（HTTP ${response.status}）`); return; }
			const data = await response.json();
			if (typeof data?.accessToken !== "string" || !data.accessToken) return;
			const seconds = typeof data.expireIn === "number" ? data.expireIn : 0;
			token = { value: data.accessToken, until: Date.now() + (seconds - 60) * 1000 };
			return token.value;
		})().finally(() => { refresh = undefined; });
		return refresh;
	}

	async function send(target: CardTarget, id: string, view: CardView | ProgressCopy) {
		try {
			const accessToken = await getToken();
			if (!accessToken) return false;
			const group = target.chatType === "group";
			const robotCode = credentials.clientId;
			const response = await request("/v1.0/card/instances/createAndDeliver", {
				outTrackId: id, cardTemplateId: template, callbackType: "STREAM", userIdType: 1,
				cardData: dingCardData(view),
				...(group ? {
					openSpaceId: `dtv1.card//IM_GROUP.${target.chatId}`,
					imGroupOpenSpaceModel: { supportForward: false },
					imGroupOpenDeliverModel: { robotCode },
				} : {
					openSpaceId: `dtv1.card//IM_ROBOT.${target.staffId}`,
					imRobotOpenSpaceModel: { supportForward: false },
					imRobotOpenDeliverModel: { robotCode, spaceType: "IM_ROBOT" },
				}),
			}, accessToken);
			if (!response.ok) {
				if (response.status === 401 && token?.value === accessToken) token = undefined;
				log("dingtalk", `卡片投放失败（HTTP ${response.status}）`);
				return false;
			}
			const data = await response.json();
			return data?.success === true && data.result?.outTrackId === id && data.result?.deliverResults?.[0]?.success === true;
		} catch { return false; }
	}

	async function update(id: string, view: CardView | ProgressCopy) {
		const accessToken = await getToken();
		if (!accessToken) throw new Error("卡片凭证不可用");
		const response = await request("/v1.0/card/instances", {
			outTrackId: id, cardData: dingCardData(view),
		}, accessToken, "PUT");
		if (response.status === 401 && token?.value === accessToken) token = undefined;
		if (!response.ok) {
			log("dingtalk", `更新卡片失败（HTTP ${response.status}）`);
			throw new Error("更新卡片失败");
		}
		const data = await response.json();
		if (data?.success !== true || data.result === false) throw new Error("未确认卡片更新");
		const state = "step" in view ? (view.step === "submitted" ? view.progress?.state ?? view.step : view.step) : view.state;
		log("dingtalk", `进度卡片已更新｜${state}｜pid=${process.pid}`);
	}

	function textProgress(target: CardTarget): ProgressWriter {
		const id = randomUUID();
		let created = false;
		return async copy => {
			if (created) return update(id, copy);
			created = await send(target, id, copy);
			if (!created) throw new Error("未确认进度卡片投放");
		};
	}
	return Object.assign(send, { update, textProgress });
}
