import assert from "node:assert/strict";
import test from "node:test";
import { INTAKE_TOPICS, MENU_GROUPS, MORE_TOPICS, intakeFocus, type IntakeTopic } from "../src/agent/intake.ts";
import { createIntakeCards, isMenuRequest, menuHint } from "../src/im/intake-cards.ts";
import { dingCardData } from "../src/adapters/dingtalk/cards.ts";
import { buildIntakeCard } from "../src/adapters/feishu/cards.ts";

test("Narrow two-column buttons use compact text while forms retain the full question", () => {
	// The mobile chat showed three CJK characters before the ellipsis. ETF fits in two.
	const units = (label: string) => [...label.replaceAll("ETF", "基金")].length;
	const menu = JSON.stringify(buildIntakeCard("test", { step: "menu", revision: 0 }));
	// At 224 px, the preview has 200 px for a line of 15 px text.
	assert.ok(units(menuHint) <= 13);
	const more = JSON.stringify(buildIntakeCard("test", { step: "more", revision: 1 }));
	for (const [key, { button, submit, label, hint }] of Object.entries(INTAKE_TOPICS)) {
		assert.ok(units(hint) <= 13, hint);
		assert.ok(units(button) <= 3 && units(submit) <= 3, button);
		if (MORE_TOPICS.some(topic => topic === key)) {
			assert.ok(!menu.includes(button) && more.includes(button), key);
		} else assert.ok(menu.includes(key === "challenge" ? label : button));
		assert.notEqual(button, label);
	}
});

test("Each investor question works with a name alone and shows its own next action", () => {
	const topics: IntakeTopic[] = [...MENU_GROUPS.flatMap(group => [...group.topics]), "challenge", ...MORE_TOPICS];
	assert.deepEqual(topics.sort(), Object.keys(INTAKE_TOPICS).sort());
	assert.equal(INTAKE_TOPICS.hold.scene, "drawdown");
	assert.equal(INTAKE_TOPICS.timing.scene, "timing");
	assert.notEqual(INTAKE_TOPICS.hold.hint, INTAKE_TOPICS.timing.hint);
	assert.ok(isMenuRequest(" 菜单 "));
	assert.ok(!isMenuRequest("菜单里有什么？"));
	for (const topic of topics) {
		const cards = createIntakeCards();
		const { id } = cards.open({ chatType: "group" })!;
		const form = cards.act(id, () => true, { move: "choose", topic, revision: 0 })!;
		const copy = INTAKE_TOPICS[topic];
		const data = dingCardData(form.view).cardParamMap;
		assert.equal(data.shi_title, copy.label);
		assert.equal(data.shi_submit, copy.submit);
		assert.equal(data.shi_hint, copy.hint);
		const feishu = JSON.stringify(buildIntakeCard(id, form.view));
		for (const text of [copy.submit, copy.hint, copy.focus]) assert.ok(feishu.includes(text));
		const sent = cards.act(id, () => true, { move: "submit", subject: "测试标的", revision: 1 })!;
		assert.deepEqual(sent.intake, { topic, subject: "测试标的" });
		assert.equal(dingCardData(sent.view).cardParamMap.shi_again, "0");
		assert.doesNotMatch(JSON.stringify(buildIntakeCard(id, sent.view)), /再问这只|测试标的/);
		assert.equal(cards.act(id, () => true, { move: "again", revision: 2 })!.view.step, "submitted");
	}
});

test("Secondary lookups keep navigation separate from consultation and return to the right page", () => {
	const cards = createIntakeCards();
	const { id } = cards.open({ chatType: "direct" })!;
	const act = (move: string, revision: number, topic?: string) =>
		cards.act(id, () => true, { move, revision, topic, subject: "600519" })!;
	assert.equal(act("more", 0).view.step, "more");
	assert.equal(act("choose", 0, "hold").view.revision, 1);
	assert.equal(act("choose", 1, "recent").view.step, "more");
	assert.equal(act("choose", 1, "etf").view.step, "form");
	assert.equal(act("back", 2).view.step, "more");
	assert.equal(act("back", 3).view.step, "menu");
	act("choose", 4, "business");
	act("submit", 5);
	act("again", 6);
	assert.equal(act("more", 7).intake, undefined);
	assert.deepEqual(act("choose", 8, "income").intake, { topic: "income", subject: "600519" });
});

test("V5 promotes two time horizons, while V4 and V3 callbacks remain usable", () => {
	assert.deepEqual(MENU_GROUPS.map(group => group.topics), [["drawdown", "recent"], ["business", "valuation"], ["timing", "hold"]]);
	assert.match(intakeFocus("drawdown"), /盘后/);
	assert.match(intakeFocus("recent"), /五个交易日/);
	const cards = createIntakeCards();
	const { id } = cards.open({ chatType: "direct" })!;
	const act = (move: string, revision: number, topic?: IntakeTopic) => cards.act(id, () => true, { move, revision, topic })!;
	assert.equal(act("choose", 0, "add").view.step, "form");
	act("back", 1);
	act("more", 2);
	assert.equal(act("choose", 3, "drawdown").view.step, "form");
	assert.equal(act("back", 4).view.step, "more");
	assert.equal(act("choose", 5, "exit").view.step, "form");
});

test("Challenge accepts a new hypothesis after reuse and never silently repeats the last question", () => {
	const cards = createIntakeCards();
	const { id } = cards.open({ chatType: "direct" })!;
	const act = (move: string, revision: number, details = {}) => cards.act(id, () => true, { move, revision, ...details })!;
	act("choose", 0, { topic: "add" });
	act("submit", 1, { subject: "示例股票", question: "想摊低成本" });
	act("again", 2);
	const challenge = act("choose", 3, { topic: "challenge" });
	assert.equal(challenge.view.step, "form");
	assert.equal(challenge.intake, undefined);
	assert.deepEqual(act("submit", 4, { question: "订单会增长" }).intake,
		{ subject: "示例股票", topic: "challenge", question: "订单会增长" });
	assert.equal(act("submit", 4).intake, undefined);
	assert.match(intakeFocus("challenge"), /反证/);
	assert.match(intakeFocus("exit"), /减仓和退出/);
});

test("Private follow-ups reuse only the confirmed input within the original expiry and revision", t => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const cards = createIntakeCards();
	const { id } = cards.open({ chatType: "direct" }, Date.now() + 5000)!;
	const act = (move: string, revision: number, fields: object = {}) =>
		cards.act(id, () => true, { move, revision, ...fields })!;
	act("choose", 0, { topic: "quote" });
	const sent = act("submit", 1, { subject: " 600519 ", question: "上周五" });
	assert.equal(dingCardData(sent.view).cardParamMap.shi_again, "1");
	assert.match(JSON.stringify(buildIntakeCard(id, sent.view)), /再问这只/);
	assert.equal(cards.act(id, () => false, { move: "again", revision: 2 }), undefined);
	const menu = act("again", 2);
	assert.match(dingCardData(menu.view).cardParamMap.shi_title, /600519/);
	assert.match(dingCardData(menu.view).cardParamMap.shi_hint, /直接提交/);
	assert.equal(act("submit", 1, { subject: "重复" }).intake, undefined);
	const fields = { topic: "hold", subject: "篡改", question: "旧问题" };
	assert.deepEqual(act("choose", 3, fields).intake, { topic: "hold", subject: "600519" });
	assert.equal(act("choose", 3, fields).intake, undefined);
	act("again", 4);
	t.mock.timers.tick(5001);
	assert.equal(act("choose", 5, fields).view.step, "expired");
});
