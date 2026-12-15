import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDingCardSender } from "../src/adapters/dingtalk/cards.ts";
import { feishuTextProgress } from "../src/adapters/feishu/progress.ts";
import { createIMHandler } from "../src/im/handler.ts";
import { cardCopy, createIntakeCards, type CardView } from "../src/im/intake-cards.ts";
import { trackProgress, type ProgressCopy } from "../src/im/progress.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("A private quote status keeps the subject, evidence and time within three lines", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const copies: { title: string; hint: string }[] = [];
	const job = trackProgress("dingtalk", async progress => {
		copies.push(cardCopy({ step: "submitted", revision: 2, topic: "quote", reuse: "600519", progress }));
	}, false, "quote");
	job.observe({ event: "tool_start", tool: "tunmeng_market_quotes" });
	t.mock.timers.tick(3000);
	await flush();
	assert.equal(copies[0].title, "查行情 · 获取报价");
	job.observe({ event: "market_read", tool: "tunmeng_market_quotes", usable: true, durationMs: 200 });
	t.mock.timers.tick(5000);
	await flush();
	assert.equal(copies[1].hint, "600519\n已查到行情\n已用 8 秒");
	for (const tool of ["tunmeng_fundamentals", "tunmeng_events_risk", "tunmeng_news"]) {
		job.observe({ event: "market_read", tool, usable: true, durationMs: 600 });
	}
	for (const delay of [5000, 30_000, 30_000]) {
		t.mock.timers.tick(delay);
		await flush();
	}
	assert.equal(copies.at(-1)?.hint, "600519\n已查到 4 类资料\n已用 1 分 13 秒 · 可先忙");
	await job.finish("sent", true);
	assert.doesNotMatch(copies.at(-1)!.hint, /可先忙/);
	assert.ok(copies.every(copy => copy.hint.split("\n").length <= 3));
});

test("Feishu text progress edits a single reply to the original question", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const messages: [string, string, string?][] = [];
	const write = feishuTextProgress({
		async sendMessage(chat, text, parent) { messages.push([chat, text, parent]); return "status"; },
		async updateMessage(id, text) { messages.push([id, text]); },
	}, "chat", "question");
	const job = trackProgress("feishu", write, false);
	t.mock.timers.tick(2000);
	await flush();
	job.observe({ event: "market_read", tool: "tunmeng_news", usable: true, durationMs: 120 });
	t.mock.timers.tick(5000);
	await flush();
	await job.finish("partial", true);
	assert.deepEqual(messages.map(m => m[0]), ["chat", "status", "status"]);
	assert.equal(messages[0][2], "question");
	assert.match(messages[1][1], /已查到资讯/);
	assert.match(messages[2][1], /部分送达/);
});

test("Failed status creation is not repeated, even if the consultation takes another minute", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let attempts = 0;
	const job = trackProgress("dingtalk", async () => { attempts++; throw new Error("unconfirmed"); }, false);
	t.mock.timers.tick(2000);
	await flush();
	t.mock.timers.tick(60_000);
	await job.finish("sent", true);
	assert.equal(attempts, 1);
});

test("A slow or rejected progress update does not block the reply or the next question", async t => {
	const directory = await mkdtemp(join(tmpdir(), "shi-progress-"));
	process.env.SHI_WORKSPACE_DIR = join(directory, "workspace");
	t.after(() => rm(directory, { recursive: true, force: true }));
	const replies: string[] = [];
	const states: string[] = [];
	let release!: () => void;
	const hold = new Promise<void>(resolve => { release = resolve; });
	const handle = createIMHandler({
		platform: "dingtalk", accountId: "test", directory, health: "", mediaHelp: "", emptyMessage: "",
		settings: { enabled: true, allowed_chats: ["chat"], allowed_users: ["sender"] },
		async ask(request) {
			return { answered: true, text: request.text, codes: [], commit() {} };
		},
	});
	const common = {
		chatId: "chat", chatType: "direct" as const, senderId: "sender",
		async reply(text: string) { replies.push(text); return { status: "sent" as const }; },
	};
	const first = handle({
		...common, id: "first", text: "first", intake: { topic: "quote", subject: "600519" },
		async writeProgress(copy) { states.push(copy.state); await hold; throw new Error("rejected"); },
	});
	const second = handle({ ...common, id: "second", text: "second" });
	await flush();
	try {
		assert.deepEqual(states, ["done"]);
		assert.deepEqual(replies, ["first", "second"]);
	} finally {
		release();
		await Promise.all([first, second]);
	}
});

test("Slow text questions show one DingTalk receipt and update it through queue, evidence and delivery", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_790_000_000_000 });
	const writes: { method: string; id: string; title: string; hint: string; again: string }[] = [];
	const post: typeof fetch = async (url, init) => {
		if (String(url).endsWith("/accessToken")) return Response.json({ accessToken: "test", expireIn: 7200 });
		const { cardData: { cardParamMap: params }, outTrackId } = JSON.parse(String(init?.body));
		writes.push({ method: init!.method!, id: outTrackId, title: params.shi_title, hint: params.shi_hint, again: params.shi_again });
		return Response.json({ success: true, result: { outTrackId, deliverResults: [{ success: true }] } });
	};
	const sender = createDingCardSender({ clientId: "app", clientSecret: "test" }, "test.schema", post);
	const target = { chatId: "chat", staffId: "staff", chatType: "direct" as const };
	const quick = trackProgress("dingtalk", sender.textProgress(target), false);
	t.mock.timers.tick(1900);
	await quick.finish("sent", true);
	assert.equal(writes.length, 0);
	const job = trackProgress("dingtalk", sender.textProgress(target), true);
	t.mock.timers.tick(1000);
	await flush();
	assert.match(writes[0].title, /排队/);
	job.observe({ event: "dequeued" });
	job.observe({ event: "tool_start", tool: "tunmeng_market_search" });
	job.observe({ event: "market_read", tool: "tunmeng_news", usable: false, durationMs: 500 });
	t.mock.timers.tick(5000);
	await flush();
	assert.match(writes[1].title, /核对代码/);
	assert.doesNotMatch(writes[1].hint, /已查到/);
	for (const tool of ["tunmeng_market_quotes", "tunmeng_market_quotes", "tunmeng_market_history", "unknown_tool"])
		job.observe({ event: "market_read", tool, usable: true, durationMs: 50 });
	t.mock.timers.tick(4999);
	assert.equal(writes.length, 2);
	t.mock.timers.tick(1);
	await flush();
	assert.match(writes[2].hint, /已查到行情、走势\n已用 11 秒/);
	t.mock.timers.tick(30_000);
	await flush();
	assert.match(writes[3].hint, /41 秒/);
	job.stop();
	t.mock.timers.tick(40_000);
	await job.finish("sent", true);
	t.mock.timers.tick(90_000);
	await flush();
	assert.deepEqual(writes.map(w => w.method), ["POST", "PUT", "PUT", "PUT", "PUT"]);
	assert.ok(writes.every(w => w.id === writes[0].id && w.again === "0"));
	assert.doesNotMatch(JSON.stringify(writes), /unknown_tool|tunmeng_|资讯/);
	assert.match(writes[4].title, /已回复/);
});

test("Failed consultation or unconfirmed delivery is never marked answered", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	for (const [delivery, expected] of [["sent", /超时/], ["partial", /部分/], ["failed", /未确认/]] as const) {
		const writes: ProgressCopy[] = [];
		const job = trackProgress("dingtalk", async copy => { writes.push(copy); }, false, "quote");
		job.observe({ event: "consultation_end", outcome: "timeout" });
		await job.finish(delivery, false);
		assert.equal(writes.length, 1);
		assert.equal(writes[0].state, "warning");
		assert.match(writes[0].title, expected);
		assert.doesNotMatch(writes[0].title, /已回复/);
	}
});

test("An old in-flight update cannot replace a reopened menu or change the next question", async () => {
	const cards = createIntakeCards();
	const { id } = cards.open({ chatType: "direct" })!;
	const act = (move: string, revision: number, topic = "quote") =>
		cards.act(id, () => true, { move, revision, topic, subject: "600519" })!;
	act("choose", 0);
	act("submit", 1);
	const sent: CardView[] = [];
	let release!: () => void;
	const hold = new Promise<void>(resolve => { release = resolve; });
	const write = cards.progress(id, 2, async view => { sent.push(view); await hold; });
	const initial = write({ state: "active", title: "查询", hint: "行情" });
	const duplicate = act("submit", 1);
	assert.equal(duplicate.intake, undefined);
	assert.deepEqual(duplicate.view, sent[0]);
	const next = act("again", 2);
	release();
	await initial;
	assert.deepEqual(sent.at(-1), next.view);
	assert.equal(act("choose", 3, "hold").intake?.topic, "hold");
	await write({ state: "done", title: "旧问题", hint: "结束" });
	assert.equal(sent.length, 2);
	assert.equal(act("submit", 1).view.revision, 4);
});
