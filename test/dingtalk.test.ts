import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from "dingtalk-stream";
import type { ConsultRequest } from "../src/agent/consult.ts";
import { INTAKE_TOPICS, MENU_GROUPS, MORE_TOPICS, type IntakeTopic } from "../src/agent/intake.ts";
import { connectDingTalk, createDingTalkHandlers, createDingTalkMessageHandler, dingtalkCredentials } from "../src/adapters/dingtalk/index.ts";
import { createDingCardSender, dingCardData, type DingCardResponse } from "../src/adapters/dingtalk/cards.ts";
import { CFG } from "../src/core/config.ts";
import { scopeKey, type ConnectionStatus } from "../src/im/handler.ts";

const settings = { enabled: true, allowed_chats: ["chat"], allowed_users: ["sender"] };
const now = Date.now();
function callback(id: string, patch: Record<string, unknown> = {}, callbackId = id) {
	return {
		headers: { messageId: callbackId },
		data: JSON.stringify({ msgId: id, conversationId: "chat", senderId: "sender", conversationType: "1",
			createAt: now, msgtype: "text", text: { content: id },
			sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=synthetic", sessionWebhookExpiredTime: now + 120_000, ...patch }),
	};
}

test("DingTalk template pairs every investor question with the correct callback", async () => {
	const source = await readFile(new URL("../docs/shi-dingtalk-card.json", import.meta.url), "utf8");
	const template = JSON.parse(source);
	const editor = JSON.parse(template.editorData);
	const callbacks = (template.widgetInfo as string).split("\n").filter(line => line.includes('onTap="@dtSendOutData'));
	const keys: IntakeTopic[] = [...MENU_GROUPS.flatMap(group => [...group.topics]), "challenge", ...MORE_TOPICS];
	type Component = { componentName: string; props: { text: { content: string }; params: { name: string; value: string }[] }; children?: Component[] };
	const flatten = (node: Component): Component[] => [node, ...(node.children?.flatMap(flatten) ?? [])];
	const nodes = flatten(editor.schema.componentsTree[0]);
	// The native builder starts warning at 40, including the root and the columns.
	assert.ok(nodes.length < 40, `DingTalk template has ${nodes.length} components`);
	assert.ok(nodes.some(n => n.componentName === "BaseText" && n.props.text.content.includes("${shi_error}")));
	assert.ok(template.widgetInfo.includes("data.cardData.shi_error"));
	const controls = nodes.filter(node => node.componentName === "SingleButton");
	const choices = controls.filter(button => button.props.params.some(p => p.value === "choose"));
	assert.deepEqual(controls.filter(b => b.props.params.some(p => p.value === "back")).map(b => b.props.text.content),
		["返回主菜单", "返回"]);
	assert.equal(choices.length, keys.length);
	for (const [i, key] of keys.entries()) {
		const fullWidth = key === "challenge" || MORE_TOPICS.some(topic => topic === key);
		const label = fullWidth ? INTAKE_TOPICS[key].label : INTAKE_TOPICS[key].button;
		assert.equal(choices[i].props.text.content, label);
		assert.equal(choices[i].props.params.find(p => p.name === "topic")?.value, key);
		assert.ok(template.widgetInfo.includes(label), label);
		assert.equal(callbacks.filter(line => line.includes(`&#039;topic&#039;, &#039;${key}&#039;`)).length, 1);
	}
	assert.equal(callbacks.filter(line => line.includes("&#039;move&#039;, &#039;more&#039;")).length, 1);
	assert.equal(callbacks.filter(line => line.includes("&#039;move&#039;, &#039;back&#039;")).length, 2);
	for (const { title } of MENU_GROUPS) assert.ok(template.widgetInfo.includes(title));
	assert.equal(callbacks.filter(line => line.includes("&#039;move&#039;, &#039;again&#039;")).length, 1);
	assert.ok(template.widgetInfo.includes("data.cardData.shi_submit"));
	assert.ok(template.widgetInfo.includes("data.cardData.shi_again"));
	for (const field of ["subject", "question"]) {
		assert.ok(template.widgetInfo.includes(`dataKey="${field}"`));
		assert.ok(template.widgetInfo.includes(`data.localData.${field}`));
	}
	assert.deepEqual(editor.mockData.cardData, dingCardData({ step: "menu", revision: 0 }).cardParamMap);
	assert.ok(template.widgetInfo.includes("data.cardData.shi_revision"));
});

test("DingTalk reports an open socket without a REGISTERED frame", { timeout: 5000 }, async t => {
	const previous = CFG.dingtalk;
	CFG.dingtalk = { ...settings, card_template_id: "test.schema" };
	t.after(() => { CFG.dingtalk = previous; });
	for (const key of ["SHI_DINGTALK_CLIENT_ID", "SHI_DINGTALK_CLIENT_SECRET"]) {
		const value = process.env[key];
		process.env[key] = "test";
		t.after(() => { if (value === undefined) delete process.env[key]; else process.env[key] = value; });
	}
	const dial = t.mock.method(DWClient.prototype, "connect", async function (this: DWClient) {
		this.connected = true;
	});
	t.mock.method(DWClient.prototype, "disconnect", () => {});
	const statuses: ConnectionStatus[] = [];
	let markDisconnected!: () => void;
	const disconnected = new Promise<void>(resolve => { markDisconnected = resolve; });
	const connector = await connectDingTalk(status => {
		statuses.push(status);
		if (status === "error") markDisconnected();
	});
	t.after(() => connector.disconnect());
	const client = dial.mock.calls[0].this as DWClient;
	assert.deepEqual(client.config.subscriptions.map(subscription => subscription.topic), [TOPIC_ROBOT, TOPIC_CARD]);
	assert.equal(client.registered, false);
	assert.deepEqual(statuses, ["connecting", "connected"]);
	client.connected = false;
	await disconnected;
	assert.deepEqual(statuses, ["connecting", "connected", "error"]);
});

test("DingTalk credentials prefer config.json, fall back to the environment, and reject a mismatch", t => {
	const previous = CFG.dingtalk;
	const keys = ["SHI_DINGTALK_CLIENT_ID", "SHI_DINGTALK_CLIENT_SECRET"] as const;
	const saved = keys.map(key => process.env[key]);
	t.after(() => {
		CFG.dingtalk = previous;
		keys.forEach((key, index) => {
			const value = saved[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	});
	keys.forEach(key => { delete process.env[key]; });
	const access = { enabled: true, allowed_chats: ["chat"], allowed_users: ["sender"] };
	CFG.dingtalk = { ...access, client_id: "cfg-id", client_secret: "cfg-secret" };
	assert.deepEqual(dingtalkCredentials(), { clientId: "cfg-id", clientSecret: "cfg-secret" });
	CFG.dingtalk = access;
	process.env.SHI_DINGTALK_CLIENT_ID = "env-id";
	process.env.SHI_DINGTALK_CLIENT_SECRET = "env-secret";
	assert.deepEqual(dingtalkCredentials(), { clientId: "env-id", clientSecret: "env-secret" });
	CFG.dingtalk = { ...access, client_id: "env-id", client_secret: "other-secret" };
	assert.throws(dingtalkCredentials, /Client Secret/);
});

test("DingTalk card picks a route, validates the form and submits once through the original conversation", { timeout: 5000 }, async t => {
	const directory = await mkdtemp(join(tmpdir(), "shi-dingtalk-card-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	process.env.SHI_WORKSPACE_DIR = join(directory, "workspace");
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	const acknowledgements = new Map<string, DingCardResponse | null>();
	const cardIds: string[] = [];
	const updates: { id: string; params: Record<string, string> }[] = [];
	const replies: string[] = [];
	const requests: ConsultRequest[] = [];
	let tokenRequests = 0;
	let failDelivery = false;
	const post: typeof fetch = async (url, init) => {
		const path = new URL(String(url)).pathname;
		const payload = JSON.parse(String(init?.body));
		assert.equal(init?.redirect, "error");
		if (path === "/v1.0/oauth2/accessToken") {
			tokenRequests++;
			assert.deepEqual(payload, { appKey: "app", appSecret: "fixture" });
			return Response.json({ accessToken: "fixture-token", expireIn: 7200 });
		}
		if (path === "/v1.0/card/instances") {
			assert.equal(init?.method, "PUT");
			assert.equal(new Headers(init?.headers).get("x-acs-dingtalk-access-token"), "fixture-token");
			updates.push({ id: payload.outTrackId, params: payload.cardData.cardParamMap });
			return Response.json({ success: true, result: true });
		}
		if (path === "/v1.0/card/instances/createAndDeliver") {
			assert.equal(new Headers(init?.headers).get("x-acs-dingtalk-access-token"), "fixture-token");
			assert.equal(payload.cardTemplateId, "test.schema");
			assert.equal(payload.callbackType, "STREAM");
			assert.equal(payload.cardData.cardParamMap.shi_step, "menu");
			assert.equal(payload.userIdType, 1);
			if (payload.imGroupOpenDeliverModel) {
				assert.equal(payload.openSpaceId, "dtv1.card//IM_GROUP.chat");
				assert.equal(payload.imGroupOpenDeliverModel.robotCode, "app");
			} else {
				assert.equal(payload.openSpaceId, "dtv1.card//IM_ROBOT.staff");
				assert.equal(payload.imRobotOpenDeliverModel.spaceType, "IM_ROBOT");
			}
			cardIds.push(payload.outTrackId);
			return Response.json({ success: true, result: { outTrackId: payload.outTrackId, deliverResults: [{ success: !failDelivery }] } });
		}
		assert.equal(path, "/robot/sendBySession");
		replies.push(payload.markdown.text);
		return Response.json({ errcode: 0 });
	};
	const handlers = createDingTalkHandlers((id, response) => acknowledgements.set(id, response), {
		accountId: "app", settings: { ...settings, allowed_users: ["sender", "another"] }, directory, post,
		sendCard: createDingCardSender({ clientId: "app", clientSecret: "fixture" }, "test.schema", post),
		async ask(request, options) {
			assert.equal(acknowledgements.get("submit")?.cardData.cardParamMap.shi_step, "submitted");
			assert.equal(options?.deadline, now + 110_000);
			requests.push(request);
			if (request.intake?.topic === "valuation") {
				options?.run?.record({ event: "market_read", tool: "tunmeng_market_quotes", usable: true, durationMs: 135 });
				t.mock.timers.tick(3000);
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			return { answered: true, text: "已完成估值咨询", codes: ["hk00700"], commit() {} };
		},
	});
	const menu = (id: string, group = false) => callback(id, {
		text: { content: "/menu" }, senderStaffId: "staff", senderCorpId: "corp",
		...(group ? { conversationType: "2", isInAtList: true } : {}),
	});
	await handlers.onMessage(callback("forbidden-menu", { text: { content: "/menu" }, senderId: "unknown" }));
	assert.equal(cardIds.length, 0);
	await handlers.onMessage(menu("menu", true));
	assert.equal(acknowledgements.get("menu"), null);
	assert.equal(cardIds.length, 1);
	const action = (id: string, params: object, origin: object = {}) => handlers.onCard({ headers: { messageId: id }, data: JSON.stringify({
		type: "actionCallback", outTrackId: cardIds[0], userId: "staff", corpId: "corp", spaceId: "chat", spaceType: "IM_GROUP", ...origin,
		content: JSON.stringify({ cardPrivateData: { actionIds: [id], params } }),
	}) });
	const choose = { move: "choose", revision: "0", topic: "valuation" };
	await action("other-user", choose, { userId: "another" });
	await action("other-chat", choose, { spaceId: "unknown" });
	assert.equal(acknowledgements.get("other-user"), null);
	assert.equal(acknowledgements.get("other-chat"), null);
	await action("choose", choose);
	assert.equal(acknowledgements.get("choose")?.cardData.cardParamMap.shi_title, "现在贵不贵");
	await action("empty", { move: "submit", revision: "1", subject: " " });
	assert.match(acknowledgements.get("empty")!.cardData.cardParamMap.shi_error, /填写名称或代码/);
	await action("back", { move: "back", revision: "1" });
	await action("choose-again", { ...choose, revision: "2" });
	await action("stale", { move: "submit", revision: "1", subject: "旧表单" });
	assert.equal(requests.length, 0);
	const form = { move: "submit", revision: "3", topic: "quote", subject: " hk00700 ", question: "与同行相比贵吗？" };
	await Promise.all([action("submit", form), action("duplicate", form)]);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].scope, scopeKey(["dingtalk", "app", "chat", "sender"]));
	assert.deepEqual(requests[0].intake, { topic: "valuation", subject: "hk00700", question: "与同行相比贵吗？" });
	assert.deepEqual(replies, ["已完成估值咨询"]);
	assert.equal(updates.length, 2);
	assert.ok(updates.every(u => u.id === cardIds[0] && u.params.shi_revision === "4" && u.params.shi_again === "0"));
	assert.match(updates[0].params.shi_hint, /已查到行情/);
	assert.match(updates[1].params.shi_title, /已回复/);
	assert.doesNotMatch(JSON.stringify(updates), /hk00700|同行/);
	const archive = join(directory, "workspace", "archive");
	const [run] = await readdir(archive);
	const audit = await readFile(join(archive, run, "audit.jsonl"), "utf8");
	assert.match(audit, /"event":"intake_submitted","topic":"valuation"/);
	assert.doesNotMatch(audit, /hk00700|同行/);
	await handlers.onMessage(menu("second", true));
	await handlers.onMessage(menu("direct"));
	await action("direct-click", { ...choose, topic: "quote" }, { outTrackId: cardIds[2], spaceType: "im" });
	assert.equal(acknowledgements.get("direct-click")?.cardData.cardParamMap.shi_title, "查最新行情");
	assert.equal(acknowledgements.get("direct-click")?.cardData.cardParamMap.shi_step, "form");
	const direct = { outTrackId: cardIds[2], spaceType: "im" };
	await action("direct-submit", { move: "submit", revision: "1", subject: "600519", question: "上周" }, direct);
	assert.equal(acknowledgements.get("direct-submit")?.cardData.cardParamMap.shi_again, "1");
	await action("again", { move: "again", revision: "2" }, direct);
	await action("holding", { move: "choose", topic: "hold", revision: "3" }, direct);
	await action("repeated", { move: "choose", topic: "hold", revision: "3" }, direct);
	assert.equal(requests.length, 3);
	assert.equal(updates.at(-1)?.params.shi_again, "1");
	assert.equal(updates.at(-1)?.params.shi_revision, "4");
	assert.deepEqual(requests[2].intake, { topic: "hold", subject: "600519" });
	assert.notEqual(requests[1].messageId, requests[2].messageId);
	await action("again-hold", { move: "again", revision: "4" }, direct);
	await action("more", { move: "more", revision: "5" }, direct);
	assert.equal(acknowledgements.get("more")?.cardData.cardParamMap.shi_step, "more");
	await action("back-to-main", { move: "back", revision: "6" }, direct);
	await action("challenge", { move: "choose", topic: "challenge", revision: "7" }, direct);
	const hypothesis = acknowledgements.get("challenge")!.cardData.cardParamMap;
	assert.equal(hypothesis.shi_step, "form");
	assert.equal(hypothesis.shi_subject_example, "600519");
	assert.equal(hypothesis.shi_submit, "找反证");
	assert.equal(requests.length, 3);
	await action("test-idea", { move: "submit", revision: "8", question: "跌了这么多，应该便宜了" }, direct);
	assert.deepEqual(requests[3].intake, { topic: "challenge", subject: "600519", question: "跌了这么多，应该便宜了" });
	assert.equal(tokenRequests, 1);
	failDelivery = true;
	await handlers.onMessage(menu("fallback"));
	assert.match(replies.at(-1)!, /今天为什么涨跌[\s\S]*现在贵不贵[\s\S]*挑战我的判断[\s\S]*更多问题[\s\S]*查行情/);
	t.mock.timers.tick(115_000);
	await action("expired-card", choose, { outTrackId: cardIds[1] });
	assert.equal(acknowledgements.get("expired-card")?.cardData.cardParamMap.shi_step, "expired");
});

test("DingTalk acknowledges before consultation and deduplicates, serializes and isolates messages", { timeout: 5000 }, async () => {
	const directory = await mkdtemp(join(tmpdir(), "shi-dingtalk-"));
	const workspace = join(directory, "workspace");
	process.env.SHI_WORKSPACE_DIR = workspace;
	try {
		let release!: () => void;
		let signalStarted!: () => void;
		const hold = new Promise<void>(resolve => { release = resolve; });
		const started = new Promise<void>(resolve => { signalStarted = resolve; });
		const acknowledgements: string[] = [];
		const requests: ConsultRequest[] = [];
		const replies: string[] = [];
		let commits = 0;
		const feishuScope = scopeKey(["feishu", "app", "chat", "sender"]);
		await writeFile(join(directory, feishuScope + ".json"), JSON.stringify([
			{ ids: ["feishu-reply"], at: now, codes: [], user: "飞书消息", answer: "飞书答案" },
		]));
		const handler = createDingTalkMessageHandler(id => acknowledgements.push(id), {
			accountId: "app", settings, directory,
			async post(url, init) {
				assert.equal(new URL(String(url)).pathname, "/robot/sendBySession");
				assert.equal(init?.redirect, "error");
				assert.ok(init?.signal);
				const payload = JSON.parse(String(init?.body));
				assert.equal(payload.msgtype, "markdown");
				replies.push(payload.markdown.text);
				return Response.json({ errcode: 0 });
			},
			async ask(request, options) {
				requests.push(request);
				assert.equal(options?.deadline, now + 110_000);
				assert.equal(request.time, now);
				if (request.messageId === "first") { signalStarted(); await hold; }
				return { answered: true, text: "答复 " + request.text, codes: [], commit() { commits++; } };
			},
		});
		const first = handler(callback("first", { text: { content: "/consult 第一个问题" } }));
		assert.deepEqual(acknowledgements, ["first"]);
		assert.equal(requests.length, 0);
		const duplicate = handler(callback("first", {}, "first-retry"));
		const next = handler(callback("next"));
		assert.deepEqual(acknowledgements, ["first", "first-retry", "next"]);
		await duplicate;
		await started;
		assert.equal(requests.length, 1);
		assert.equal((await readdir(join(workspace, "runs"))).length, 2);
		release();
		await Promise.all([first, next]);
		assert.equal(requests[0].deep, true);
		assert.equal(requests[0].prior, undefined);
		assert.notEqual(requests[0].scope, feishuScope);
		assert.equal(requests[1].prior?.answer, "答复 第一个问题");
		await handler(callback("group", { conversationType: "2", isInAtList: true }));
		assert.equal(requests[2].prior, undefined);
		assert.deepEqual(replies, ["答复 第一个问题", "答复 next", "答复 group"]);
		assert.equal(commits, 3);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("DingTalk persists a pending market and the selected stock across handler restarts", async t => {
	const directory = await mkdtemp(join(tmpdir(), "shi-dingtalk-market-"));
	const oldWorkspace = process.env.SHI_WORKSPACE_DIR;
	process.env.SHI_WORKSPACE_DIR = join(directory, "workspace");
	t.after(async () => {
		if (oldWorkspace === undefined) delete process.env.SHI_WORKSPACE_DIR;
		else process.env.SHI_WORKSPACE_DIR = oldWorkspace;
		await rm(directory, { recursive: true, force: true });
	});
	const pendingSubject = "美格智能现在能买吗？";
	const open = () => createDingTalkMessageHandler(() => {}, {
		accountId: "app", settings, directory,
		async post() { return Response.json({ errcode: 0 }); },
		async ask(request) {
			switch (request.messageId) {
				case "market-pending":
					return { answered: true, codes: [], text: "请选择市场。", pendingSubject, commit() {} };
				case "market-picked":
					assert.equal(request.prior?.pendingSubject, pendingSubject);
					assert.deepEqual(request.prior?.codes, []);
					return { answered: true, codes: ["hk03268"], text: "已核定港股美格智能。", subjectName: "美格智能", commit() {} };
				default:
					assert.equal(request.prior?.pendingSubject, undefined);
					assert.equal(request.prior?.subjectName, "美格智能");
					assert.deepEqual(request.prior?.codes, ["hk03268"]);
					return { answered: true, codes: [], text: "已答复", commit() {} };
			}
		},
	});
	await open()(callback("market-pending", { text: { content: pendingSubject } }));
	await open()(callback("market-picked", { text: { content: "港股" } }));
	await open()(callback("market-followup", { text: { content: "它的主营是什么？" } }));
	const state = JSON.parse(await readFile(join(directory, scopeKey(["dingtalk", "app", "chat", "sender"]) + ".json"), "utf8"));
	assert.equal(state.length, 3);
});

test("DingTalk checks access, reply URL and expiry, and discards partial deliveries", async () => {
	const directory = await mkdtemp(join(tmpdir(), "shi-dingtalk-receipts-"));
	const workspace = join(directory, "workspace");
	process.env.SHI_WORKSPACE_DIR = workspace;
	try {
		const requests: ConsultRequest[] = [];
		const replies: string[] = [];
		const acked: string[] = [];
		let commits = 0;
		const handler = createDingTalkMessageHandler(id => acked.push(id), {
			accountId: "app", settings, directory,
			async post(_url, init) {
				replies.push(JSON.parse(String(init?.body)).markdown.text);
				return Response.json({ errcode: replies.length === 2 ? 1 : 0 });
			},
			async ask(request) {
				requests.push(request);
				return { answered: true, text: request.text === "partial" ? "长".repeat(5000) : "已答复", codes: [], commit() { commits++; } };
			},
		});
		await handler(callback("other-chat", { conversationId: "other" }));
		await handler(callback("other-user", { senderId: "other" }));
		await handler(callback("bad-url", { sessionWebhook: "https://example.com/robot/sendBySession?session=bad" }));
		await handler(callback("expired", { sessionWebhookExpiredTime: 1 }));
		await handler(callback("no-mention", { conversationType: "2", isInAtList: false }));
		assert.equal(acked.length, 5);
		assert.equal(requests.length, 0);
		assert.equal(replies.length, 0);
		await handler(callback("partial"));
		assert.equal(replies.length, 2);
		assert.equal(commits, 0);
		await handler(callback("next"));
		assert.equal(requests[1].prior, undefined);
		assert.equal(commits, 1);
		await handler(callback("too-late-for-model", { sessionWebhookExpiredTime: Date.now() + 8000 }));
		assert.equal(requests.length, 2);
		assert.match(replies.at(-1)!, /重新发送/);
		const archive = join(workspace, "archive");
		const ids = await readdir(archive);
		assert.equal(ids.length, 3);
		const summaries = await Promise.all(ids.map(async id => JSON.parse(await readFile(join(archive, id, "summary.json"), "utf8"))));
		assert.ok(summaries.some(summary => summary.consultation === "expired" && summary.delivery === "delivered"));
	} finally { await rm(directory, { recursive: true, force: true }); }
});
