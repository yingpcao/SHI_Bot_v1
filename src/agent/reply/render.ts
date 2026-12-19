import { compliance } from "../delivery.ts";
import { isAShareStock } from "../market/tools.ts";
import type { Plan } from "../routes.ts";
import type { Fact, VerifiedReply } from "../structured-reply.ts";
import { loadReplyTemplates, type ReplyProfile } from "./templates.ts";

const order = ["结论", "变化", "盘面", "理由", "假设", "估值", "走势", "情景", "测算", "关注条件", "风险", "预案", "概率", "下一步", "代价"];
const signals = { 偏积极: "🟢", 偏中性: "🟡", 偏谨慎: "🔴" };
const unique = (facts: Fact[]) => [...new Map(facts.map(fact => [fact.key, fact])).values()];
const distinct = (values: string[]) => [...new Set(values.filter(Boolean))];

function remainingGaps(gaps: string[], body: string[]) {
	const normalize = (s: string) => s.replace(/[\s，。；、：*]/g, "").replace(/工商储\/电池包/g, "工商储或电池包")
		.replace(/(?:覆盖机构|机构覆盖)(?:数量|家数)?(?:仅(?:有)?[一两二三]家|[偏较]?少|有限)/g, "机构覆盖少");
	const seen = body.map(normalize);
	return gaps.filter(gap => {
		const key = normalize(gap);
		if (!key || seen.some(other => other.includes(key) || key.length >= 10 && other.length >= 10 && key.includes(other))) return false;
		seen.push(key);
		return true;
	});
}

function references(all: Fact[], labels: Map<string, number>) {
	const numbered = (list: Fact[]) => list.map(fact => `${labels.get(fact.key)}. ${fact.text}`).join("\n");
	const baseline = all.filter(f => f.baseline), market = all.filter(f => !f.baseline);
	return [
		baseline.length ? ["**已发布内部基线**", ...distinct(baseline.map(f => f.citation || "")), numbered(baseline)].join("\n") : "",
		market.length ? "**已核实资料**\n" + numbered(market) : "",
	];
}

export function decisionReferences(reply: VerifiedReply) {
	const all = unique([...reply.facts, ...reply.analysis.flatMap(a => a.facts)]);
	const facts = all.filter(f => !["time", "date"].includes(f.field) ||
		!all.some(other => other.field === "title" && other.key.split(".").slice(0,2).join(".") === f.key.split(".").slice(0,2).join(".")))
		.sort((a, b) => Number(Boolean(b.baseline)) - Number(Boolean(a.baseline)));
	return references(facts, new Map(facts.map((fact, i) => [fact.key, i + 1]))).filter(Boolean).join("\n\n");
}

function compactFacts(facts: Fact[], summary: boolean) {
	if (!facts.length) return "";
	const groups = new Map<string, string[]>();
	for (const fact of facts) {
		const key = [fact.subject, fact.context, fact.time].filter(Boolean).join(" · ");
		const values = groups.get(key) ?? [];
		values.push(fact.metric);
		groups.set(key, values);
	}
	if (summary && facts.length > 1) return [
		"**关键数据**", "", "| 标的与口径 | 指标 |", "| --- | --- |",
		...[...groups].map(([key, values]) => `| ${key} | ${values.join("，")} |`),
	].join("\n");
	return [...groups].map(([key, values]) => [key, values.join("，")].filter(Boolean).join(" · ")).join("\n\n");
}

interface RenderOptions {
	profile?: ReplyProfile;
	autoFacts?: Fact[];
	missing?: string[];
}

export function renderVerified(reply: VerifiedReply, plan: Plan, partial: boolean, options: RenderOptions = {}) {
	const mode = plan.movement ? "movement" : plan.kind === "direct" ? "direct" : "brief";
	const profile = options.profile ?? { mode, ...loadReplyTemplates().profiles[mode] };
	const full = profile.evidenceDisplay === "full";
	const { analysis } = reply;
	const cited = unique(analysis.flatMap(p => p.facts));
	const supplied = unique([...reply.facts, ...(options.autoFacts ?? [])]);
	const all = unique([...supplied, ...cited]).sort((a, b) => Number(Boolean(b.baseline)) - Number(Boolean(a.baseline)));
	// Number after grouping, without ever truncating the evidence required by a verified paragraph.
	const labels = new Map(all.map((fact, i) => [fact.key, i + 1]));
	const displayed = new Set(analysis.flatMap(part => part.displayed));
	const inline = cited.filter(f => displayed.has(f.key));
	const decision = plan.kind === "decision";
	const movement = profile.mode === "movement";
	const headline = (decision || movement) && !["followup","change","history"].includes(profile.mode) && analysis.some(p => p.section === "结论");
	const quoted = distinct(all.filter(f => f.field === "price" && f.code && plan.codes.includes(f.code)).map(f => f.code!));
	const main = plan.codes.length === 1 ? plan.codes[0] : quoted.length === 1 ? quoted[0] : undefined;
	const name = main ? all.find(f => f.code === main && f.name && (f.source === "行情" || f.source === "分时对照"))?.name : undefined;
	const subject = movement && main && name && isAShareStock(main) ? name + "（A股）" : name ?? main ?? "";
	const stance = headline && profile.showStance && reply.stance ? signals[reply.stance] : "";
	const headings = profile.headings;
	const sections = order.flatMap(section => {
		const parts = analysis.filter(part => part.section === section);
		if (!parts.length) return [];
		const lines = parts.map(part => full && part.facts.length ? part.text + "（依据 " +
			distinct(part.facts.map(fact => String(labels.get(fact.key)))).join("、") + "）" : part.text);
		if (section === "结论" && headline) {
			// A Markdown heading is already emphasized. Avoid nested bold markers in IM.
			const first = lines[0].replaceAll("**", "");
			if (movement) {
				const title = first.replace(/。$/, "");
				return title.length <= 38 ? ["### " + [subject && !title.startsWith(subject) ? subject : "", title].filter(Boolean).join("｜"), ...lines.slice(1)]
					: [subject ? "### " + subject : "", ...lines];
			}
			const split = first.length > 32 && !parts[0].facts.some(f => f.field === "title") ? first.match(/^([^：。！]{4,27})[：。！](.+)$/) : null;
			if (!split && first.length > 36) {
				const short = [subject, stance && stance + " " + reply.stance].filter(Boolean).join("｜");
				return short ? ["### " + short, ...lines] : lines;
			}
			const title = [stance, split?.[1] ?? first].filter(Boolean).join(" ");
			return ["### " + [subject, title].filter(Boolean).join("｜"), split?.[2] ?? "", ...lines.slice(1)];
		}
		const caption = section === "盘面" && plan.compare === "recent" ?
			headings["近期盘面"] ?? headings[section] : headings[section];
		const paragraphs = lines.length > 1 && section !== "结论" ? lines.map(line => "- " + line).join("\n") : lines.join("\n\n");
		return [(caption ? `**${caption}**\n\n` : "") + paragraphs];
	});

	const gaps = remainingGaps([...reply.gaps, ...(options.missing ?? [])], analysis.map(p => p.text));
	if (movement && !analysis.some(p => ["理由", "关注条件", "风险"].includes(p.section) || /解释不了|无法解释/.test(p.text)) && !gaps.length && !reply.clarify)
		gaps.push("现有资料还不足以解释这次波动。");
	if (partial && decision && !analysis.length && !reply.clarify && !gaps.length)
		gaps.push(all.length ? "现有资料不足以形成完整判断。" : "目前缺少可核实资料，无法形成完整判断。");
	const visibleGaps = full ? gaps : gaps.slice(0, profile.maxVisibleGaps);

	// For an inline answer only add the missing price anchor. Older submissions without slots
	// still get compact evidence. Direct queries keep every requested field.
	const summary = profile.evidenceDisplay === "summary";
	const remaining = unique([...cited, ...supplied]).filter(f => !displayed.has(f.key));
	const concise = profile.mode === "followup" || profile.mode === "change";
	const extras = concise && inline.length ? [] : movement && analysis.length && inline.length ? supplied.filter(f => !displayed.has(f.key)).slice(0, profile.maxVisibleFacts) :
		!decision || !analysis.length ? remaining :
		(summary || !inline.length ? remaining : remaining.filter(f => f.field === "price" && f.code && plan.codes.includes(f.code)))
			.slice(0, profile.maxVisibleFacts);
	const context = compactFacts(extras, summary);
	if (!full && context && !summary && decision && headline) sections.splice(1, 0, context);
	return [
		plan.time === "hindsight" ? "**含后见信息**" : "",
		partial && decision && analysis.length ? "**本次仅能确认部分内容，操作判断仍需复核。**" : "",
		...sections,
		!full && (summary || !decision || !headline) ? context : "",
		visibleGaps.length ? "**仍需确认** " + visibleGaps.join(" ") : "",
		...(full ? references(all, labels) : []),
		reply.clarify,
		decision ? compliance : "",
	].filter(Boolean).join("\n\n");
}
