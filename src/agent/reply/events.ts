import type { DecisionContext } from "../decision.ts";
import type { DecisionSnapshot, ShownEvent } from "../notes.ts";
import { lookup, type Fact, type VerifiedReply } from "../structured-reply.ts";

export function displayedEvents(reply: VerifiedReply, text: string, code: string) {
	const facts = [...reply.facts, ...reply.analysis.flatMap(p => p.facts)];
	return facts.flatMap(f => f.field === "title" && f.code === code && f.time &&
		(f.source === "资讯" || f.source === "事件资料") && text.includes(f.inline)
		? [{ title: f.inline, source: f.source, published: f.time }] : []);
}

function titleKey(title: string) {
	return title.replace(/[\s：:，,。！!《》“”]/g, "");
}

export function alreadyShown(fact: Fact, shown: ShownEvent[]) {
	return shown.some(e => titleKey(e.title) === titleKey(fact.inline));
}

// Compare Shanghai publication timestamps with the instant the user asked, not the end of generation.
function timestamp(time: string) {
	return /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d)?$/.test(time)
		? Date.parse(time.replace(" ", "T") + "+08:00") : NaN;
}

export function newSince(fact: Fact, previous: DecisionSnapshot | undefined, seen: ShownEvent[], instant: number) {
	if (!previous?.at || !fact.time || alreadyShown(fact, seen)) return false;
	const published = timestamp(fact.time);
	return published > Date.parse(previous.at) && published <= instant;
}

export function noticesFor(ctx: DecisionContext, instant: number) {
	const notices: Fact[] = [];
	for (const r of ctx.rows.values()) {
		if (r.source.tool !== "tunmeng_events_risk" || r.source.view !== "notice_list" ||
			r.code !== ctx.code || !r.date || r.date > ctx.date) continue;
		const fact = lookup({ row: r.id, field: "title" }, ctx.rows, ctx.plan, ctx.date);
		if (typeof fact === "string" || !fact.time || timestamp(fact.time) > instant) continue;
		notices.push(fact);
	}
	return notices.sort((a, b) => b.time!.localeCompare(a.time!));
}

function claimsProgress(text: string) {
	const claims = text.replace(/(?:未见|没有|未发现|未查到|暂无|未有|无|等待|关注|若有)(?:任何|相关|足以改变判断的)?(?:新增|新(?:的)?(?:证据|线索|公告|消息|进展))/g, "");
	return /新增|新出现|新披露|新发布|刚刚|本轮新|新(?:的)?(?:证据|线索|公告|消息|进展)/.test(claims);
}

export function checkNewClaims(reply: VerifiedReply, previous: DecisionSnapshot | undefined, shown: ShownEvent[], instant: number) {
	reply.analysis = reply.analysis.filter(part => {
		const titles = part.facts.filter(f => f.field === "title");
		const text = titles.reduce((s, f) => s.replaceAll(f.inline, ""), part.text);
		const needsUpdate = claimsProgress(text);
		if (!titles.some(f => f.time && timestamp(f.time) > instant) &&
			(!needsUpdate || (titles.length ? titles.every(f => newSince(f, previous, shown, instant)) :
				!/公告|新闻|报道|消息|线索/.test(text)))) return true;
		reply.issues.push({ field: "analysis[" + part.order + "].text", code: "stale_event" });
		return false;
	});
}
