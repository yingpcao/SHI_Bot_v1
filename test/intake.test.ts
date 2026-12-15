import assert from "node:assert/strict";
import test from "node:test";
import { INTAKE_TOPICS, MENU_GROUPS } from "../src/agent/intake.ts";
import { createIntakeCards, isMenuRequest, menuHint } from "../src/im/intake-cards.ts";
import { dingCardData } from "../src/adapters/dingtalk/cards.ts";
import { buildIntakeCard } from "../src/adapters/feishu/cards.ts";

test("Narrow two-column buttons use compact text while forms retain the full question", () => {
	// The mobile chat showed three CJK characters before the ellipsis. ETF fits in two.
	const units = (label: string) => [...label.replaceAll("ETF", "基金")].length;
	const menu = JSON.stringify(buildIntakeCard("test", { step: "menu", revision: 0 }));
	// At 224 px, the preview has 200 px for a line of 15 px text.
	assert.ok(units(menuHint) <= 13);
	for (const { button, submit, label, hint } of Object.values(INTAKE_TOPICS)) {
		assert.ok(units(hint) <= 13, hint);
		assert.ok(units(button) <= 3 && units(submit) <= 3, button);
		assert.ok(menu.includes(button));
		assert.notEqual(button, label);
	}
});

test("Each investor question works with a name alone and shows its own next action", () => {
	const topics = MENU_GROUPS.flatMap(group => [...group.topics]);
	assert.deepEqual(topics.sort(), Object.keys(INTAKE_TOPICS).sort());
	assert.equal(INTAKE_TOPICS.hold.scene, "timing");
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
