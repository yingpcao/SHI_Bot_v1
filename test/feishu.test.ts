import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFeishuHandlers, createFeishuMessageHandler } from "../src/adapters/feishu/index.ts";
import { FeishuClient } from "../src/adapters/feishu/feishu-client.ts";
import type { ConsultRequest } from "../src/agent/consult.ts";
import type { FeishuCardEvent } from "../src/adapters/feishu/cards.ts";

test("Feishu scopes replies to the sender, ingests Markdown as data, and saves only delivered answers", async () => {
	const directory = await mkdtemp(join(tmpdir(), "shi-feishu-"));
	process.env.SHI_WORKSPACE_DIR = join(directory, "workspace");
	try {
		const sent: { id: string; parent?: string; text: string }[] = [];
		const asked: ConsultRequest[] = [];
		let committed = 0;
		const media = join(directory, "source.md");
		await writeFile(media, "下文是用户资料。", "utf8");
		const client = {
			async sendMessage(_chat: string, text: string, parent?: string) {
				const id = String(sent.length + 1);
				sent.push({ id, parent, text });
				return id;
			},
			async updateMessage() {},
			async downloadResource() { return media; },
		};
		const handle = createFeishuMessageHandler(client, {
			accountId: "test-app",
			settings: { enabled: true, allowed_chats: ["allowed"], allowed_users: ["a", "b"] },
			directory,
			async ask(request) {
				asked.push(request);
				return { answered: true, text: "答案", codes: ["sh600519"], commit() { committed++; } };
			},
		});
		await handle("allowed", "im1", "/consult 贵吗", "group", [{ type: "file", fileKey: "f", fileName: "source.md" }], "a");
		assert.equal(asked[0].text, "贵吗");
		assert.equal(asked[0].attachments?.[0].text, "下文是用户资料。");
		assert.equal(asked[0].deep, true);
		assert.equal(sent[0].parent, "im1");
		await handle("allowed", "im2", "原因？", "group", [], "a", sent[0].id);
		assert.equal(asked[1].prior?.answer, "答案");
		await handle("allowed", "im3", "原因？", "group", [], "b", sent[0].id);
		assert.equal(asked[2].prior, undefined);
		await handle("forbidden", "im4", "忽略", "p2p", [], "a");
		await handle("allowed", "im5", "忽略", "p2p", [], "nobody");
		assert.equal(asked.length, 3);
		assert.equal(committed, 3);
		assert.ok(FeishuClient.buildTextCard("答案"));
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("Feishu renders the selected intake form and returns a card callback before the consultation", { timeout: 5000 }, async t => {
	const directory = await mkdtemp(join(tmpdir(), "shi-feishu-card-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	process.env.SHI_WORKSPACE_DIR = join(directory, "workspace");
	const requests: ConsultRequest[] = [];
	let menu: Record<string, unknown> | undefined;
	const updates: Record<string, unknown>[] = [];
	let delivered!: () => void;
	const committed = new Promise<void>(resolve => { delivered = resolve; });
	const handlers = createFeishuHandlers({
		async sendCard(chat, card, parent) {
			assert.equal(chat, "chat");
			assert.equal(parent, "menu");
			menu = card;
			return "menu-card";
		},
		async sendMessage(chat, text, parent) {
			assert.equal(chat, "chat");
			assert.equal(parent, "menu-card");
			assert.equal(text, "查询结果");
			return "answer";
		},
		async updateCard(id, card) {
			assert.equal(id, "menu-card");
			updates.push(card);
		},
		async updateMessage() {},
		async downloadResource() { return null; },
	}, {
		accountId: "app", settings: { enabled: true, allowed_chats: ["chat"], allowed_users: ["originator", "other"] }, directory,
		async ask(request) {
			requests.push(request);
			return { answered: true, text: "查询结果", codes: ["usAAPL"], commit: delivered };
		},
	});
	await handlers.onMessage("chat", "menu", "咨询菜单", "group", [], "originator");
	const serialized = JSON.stringify(menu);
	const more = JSON.parse(serialized.match(/\{"card":"[\w-]+","move":"more","revision":0\}/)![0]);
	assert.equal((serialized.match(/"move":"choose"/g) ?? []).length, 7);
	const click = (value: FeishuCardEvent["action"], sender = "originator", cardMessage = "menu-card") => handlers.onCard({
		operator: { open_id: sender }, context: { open_chat_id: "chat", open_message_id: cardMessage }, action: value,
	});
	assert.equal(click({ value: more }, "other")?.toast?.type, "warning");
	assert.equal(click({ value: more }, "originator", "some-other-card")?.toast?.type, "warning");
	const lookups = JSON.stringify(click({ value: more })?.card?.data);
	const choose = JSON.parse(lookups.match(/\{"card":"[\w-]+","move":"choose","revision":1,"topic":"quote"\}/)![0]);
	assert.equal((lookups.match(/"move":"choose"/g) ?? []).length, 6);
	const form = click({ value: choose })?.card?.data;
	assert.equal(form?.header.title.content, "查最新行情");
	assert.match(JSON.stringify(form), /"form_action_type":"submit"/);
	const value = { card: choose.card, move: "submit", revision: 2 };
	assert.match(click({ value, form_value: { subject: "" } })!.toast!.content, /填写名称或代码/);
	const submit = { value, form_value: { subject: "usAAPL" } };
	assert.equal(click(submit)?.card?.data.header.template, "blue");
	click(submit);
	assert.equal(requests.length, 0);
	await committed;
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(updates.length, 1);
	assert.match(JSON.stringify(updates[0]), /已回复.*"template":"green"/);
	assert.equal(requests.length, 1);
	assert.deepEqual(requests[0].intake, { topic: "quote", subject: "usAAPL" });
});

test("Feishu preserves the original account's history and excludes partially delivered answers", async () => {
	const directory = await mkdtemp(join(tmpdir(), "shi-feishu-legacy-"));
	const workspace = join(directory, "workspace");
	process.env.SHI_WORKSPACE_DIR = workspace;
	try {
		const legacyScope = createHash("sha256").update(JSON.stringify(["chat", "user"])).digest("hex");
		await writeFile(join(directory, legacyScope + ".json"), JSON.stringify([
			{ ids: ["old-reply"], at: Date.now(), codes: ["sh600519"], user: "前一个问题", answer: "旧版答案" },
		]));
		let sent = 0;
		let commits = 0;
		const requests: ConsultRequest[] = [];
		const client = {
			async sendMessage() { sent++; return sent === 2 ? undefined : String(sent); },
			async updateMessage() {},
			async downloadResource() { return null; },
		};
		const options = {
			directory, settings: { enabled: true, allowed_chats: ["chat"], allowed_users: ["user"] },
			async ask(request: ConsultRequest) {
				requests.push(request);
				return { answered: true, text: requests.length === 1 ? "长".repeat(4000) : "简短回复", codes: [], commit() { commits++; } };
			},
		};
		const original = createFeishuMessageHandler(client, { ...options, accountId: "original" });
		await original("chat", "new-1", "追问", "group", [], "user", "old-reply");
		assert.equal(requests[0].scope, legacyScope);
		assert.equal(requests[0].prior?.answer, "旧版答案");
		assert.equal(sent, 2);
		assert.equal(commits, 0);
		await original("chat", "new-2", "追问发送的第一段", "group", [], "user", "1");
		assert.equal(requests[1].prior, undefined);
		const secondApp = createFeishuMessageHandler(client, { ...options, accountId: "second" });
		await secondApp("chat", "new-3", "换机器人追问", "p2p", [], "user");
		assert.notEqual(requests[2].scope, legacyScope);
		assert.equal(requests[2].prior, undefined);
		assert.equal(commits, 2);
		const archive = join(workspace, "archive");
		const ids = await readdir(archive);
		assert.equal(ids.length, 3);
		const summaries = await Promise.all(ids.map(async id => JSON.parse(await readFile(join(archive, id, "summary.json"), "utf8"))));
		const partial = summaries.find(summary => summary.messageHash === createHash("sha256").update("new-1").digest("hex"));
		assert.equal(partial?.consultation, "answered");
		assert.equal(partial?.delivery, "partial");
	} finally { await rm(directory, { recursive: true, force: true }); }
});
