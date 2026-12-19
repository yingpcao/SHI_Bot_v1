import type { EvidenceRow, Fact, ReplyIssue } from "../structured-reply.ts";
import type { Plan } from "../routes.ts";

// Older headlines may still provide context. This is a presentation boundary,
// not an expiry date for a filing or for a valuation baseline.
export const backgroundDays = 90;
export function oldHeadline(date: string | undefined, asOf: string) {
	return !!date && Date.parse(asOf) - Date.parse(date) > backgroundDays * 86400000;
}

export function assertsRangePosition(text: string) {
	const comparison = /(?:高于|低于|越过|突破|落在|站上|位于|跌破|超出|超过|处于)/;
	return text.split(/[。；！？]/).some(sentence => comparison.test(sentence) &&
		/合理价值|(?:情景|估值|基准).{0,18}(?:区间|上沿|下沿|上下限|上限|下限)/.test(sentence) &&
		!/^(?:若|如果|假如|只要|等到|一旦)/.test(sentence.trim()));
}

// Only annotate a direct comparison of one current CNY quote and one published
// range. Work in cents and leave ambiguous or already calculated prose alone.
export function rangeDistance(text: string, facts: Fact[]) {
	const price = facts.filter(f => f.field === "price" && f.source === "行情");
	const ranges = facts.filter(f => f.field === "合理价值区间" && f.baseline);
	if (price.length !== 1 || ranges.length !== 1 || text.includes("{{计算")) return;
	const [p] = price, [r] = ranges;
	if (!p.code || p.code !== r.code || p.currency !== "CNY" || r.currency !== "CNY") return;
	const quote = /^(\d+(?:\.\d{1,2})?)\s*元$/.exec(p.inline);
	const bounds = /^(\d+(?:\.\d{1,2})?)\s*[-–~]\s*(\d+(?:\.\d{1,2})?)\s*(?:元|人民币|CNY)(?:\/股)?$/.exec(r.inline);
	if (!quote || !bounds) return;
	const [now, low, high] = [quote[1], bounds[1], bounds[2]].map(v => Math.round(Number(v) * 100));
	if (![now, low, high].every(v => Number.isSafeInteger(v) && v > 0) || low > high) return;
	const slots = text.replace(/\{\{(?:指标)?(\d+)\}\}/g, (_, n) =>
		facts[Number(n) - 1] === p ? "报价值" : facts[Number(n) - 1] === r ? "区间值" : "其他值");
	const match = /报价值[，, ]*(?:已经|已|略|稍|明显|仍|还)*(高于|低于|落在|位于|超过|越过|跌破)([^，。；]{0,24}?)区间值(的?[上下][沿限])?(?:内)?(?=[ ，。；、]|$)/.exec(slots);
	if (!match || /其他值|[上下][沿限]/.test(match[2])) return;
	const direction = /落在|位于/.test(match[1]) ? "区间内" : /高于|超过|越过/.test(match[1]) ? "高于" : "低于";
	const boundary = match[3]?.includes("上") ? "上" : match[3]?.includes("下") ? "下" : undefined;
	const expected = now > high ? "高于" : now < low ? "低于" : "区间内";
	if (boundary === "上" && direction === "低于" || boundary === "下" && direction === "高于") {
		if (boundary === "上" ? now >= high : now <= low) return { invalid: true };
		return;
	}
	if (direction !== expected) return { invalid: true };
	if (expected === "区间内") return;
	return { fact: r, note: "（比" + (now > high ? "上沿高" : "下沿低") +
		" " + ((now > high ? now - high : low - now) / 100).toFixed(2) + " 元）" };
}

export function peComparison(text: string, facts: Fact[]) {
	const stock = facts.filter(f => f.field === "pe_ratio");
	const industry = facts.filter(f => f.field === "PeTTM");
	if (stock.length !== 1 || industry.length !== 1) return text;
	const numbers = [stock[0].inline, industry[0].inline].map(value => Number(value.replace(/\s*倍$/, "")));
	if (numbers.some(value => !Number.isFinite(value) || value <= 0)) return text;
	const multiple = numbers[0] / numbers[1];
	return text.replace(/(?:估值)?(?:溢价|高出行业|高出板块|是行业的?|约为行业的?)(?:接近|将近|大约|约)?\s*[一二两三四五六七八九十]+倍(?:左右)?/g,
		"个股市盈率约为行业的 " + multiple.toFixed(2) + " 倍");
}
function reportingEnd(check: EvidenceRow) {
	const window = [check.cells["窗口"], check.cells["触发条件"]].join(" ");
	const period = window.match(/(20\d\d)\s*年?(年报|全年|半年报|中报|一季报|三季报|Q[1-4])/i);
	if (!period) return;
	const ends: Record<string, string> = { 年报: "12-31", 全年: "12-31", 半年报: "06-30", 中报: "06-30",
		一季报: "03-31", 三季报: "09-30", Q1: "03-31", Q2: "06-30", Q3: "09-30", Q4: "12-31" };
	return period[1] + "-" + ends[period[2].toUpperCase()];
}

// Evaluate the exact evidence for one paragraph before merging accepted parts.
// Keep values and row metadata separate from the model's assertions.
export function judgmentIssue(text: string, facts: Fact[], rows: EvidenceRow[], plan: Plan, asOf: string): ReplyIssue["code"] | undefined {
	if (plan.time !== "current" || plan.movement) return;
	const has = (pattern: RegExp) => facts.some(f => pattern.test(f.field));
	const claims = text.replace(/(?:不能|不代表|不等于|无法|不足以|尚未|尚不能|仍需|未能|并非).{0,20}?(?:[，。；]|$)/g, "");
	const profits = facts.filter(f => /^(?:NPParentCompanyOwners|OperatingRevenue|OperatingProfit|GrossProfit)(?:TTM|_Q)?$/.test(f.field));
	if (plan.codes.length > 1) {
		if (/盈利能力.{0,10}(?:更强|强于|更好|领先|更高|更大)|赚钱能力更强/.test(claims)) {
			const ratios = facts.filter(f => f.time && /^(?:NetProfitRatio|ROE|ROIC|ROA)/.test(f.field));
			if (!ratios.some(a => plan.codes.every(code => ratios.some(b =>
				b.code === code && a.time === b.time && a.field === b.field)))) return "profit_basis";
		}
		if (new Set(profits.map(f => f.code)).size > 1 &&
			(profits.some(f => !f.time || !f.currency) || new Set(profits.map(f => [f.time, f.currency, f.field].join("/"))).size > 1))
			return "profit_basis";
	}
	if (plan.kind !== "decision") return;
	if (claims.split(/[。；！？]/).some(s => /低基数|基数过低|基数较低/.test(s) &&
		!/可能|或许|是否|需核|若|如果|假如|待确认|不确定/.test(s)) &&
		!facts.some(a => /^NPParentCompanyOwners(?:_Q)?$/.test(a.field) && a.time &&
			facts.some(b => b.code === a.code && b.field === a.field && b.time ===
				String(Number(a.time!.slice(0, 4)) - 1) + a.time!.slice(4)))) return "unsupported_cause";
	for (const [i, row] of rows.entries()) {
		if (facts[i].field === "title" && oldHeadline(row.date, asOf)) {
			const dated = text.includes("{{日期" + (i + 1) + "}}");
			if (!dated || !/历史|当时|此前|旧消息|旧闻|过往/.test(text) ||
				/最新|刚刚|新增|直接导致|今天|仍然有效|足以证明|撑不住/.test(claims)) return "stale_event";
		}
		if (facts[i].field !== "触发条件" || !facts[i].baseline) continue;
		const end = reportingEnd(row);
		const measurements = rows.filter(r => r.code === row.code && r.source.tool === "tunmeng_fundamentals" && r.source.view === "finance");
		if (/证伪|预警/.test(row.cells["类型"] ?? "") &&
			/(?:守住|未触发|不触发|没触发|不跌破|未跌破|高于|只要|站上|保住).{0,42}(?:有支撑|成立|得到验证|已验证|证实|证明|确认|兑现|可以买|能买入|就买|就能加仓)/.test(claims))
			return "threshold_basis";
		const asserted = claims.replace(/(?:若|如果|假如|即使|即便|只要|一旦)[^，。；]*/g, "");
		if (end && (end > asOf || !measurements.some(r => r.date === end)) &&
			/已达标|已经?通过|已满足|已兑现|已验证|未触发|未跌破|没恶化|未恶化|没有恶化|已经?企稳|仍在.{0,12}之上|尚在.{0,12}之上|守住了|已守住|风险解除/.test(asserted))
			return "period_basis";
	}
	if (has(/^PeTTM$/) && (has(/^(?:pe_fwd|pe|pe_lyr)$/) && /(?:高于|低于|贵|便宜|溢价|折价)/.test(claims) ||
		/(?:回落|回到|降到|降至|接近|跌到|低于|达到).{0,16}(?:行业|板块|均值|平均|中枢|\{\{)/.test(claims) &&
		/买入|考虑入场|再考虑|建仓|加仓|上车|入场线|买点|重新考虑|抄底/.test(claims)))
		return "valuation_basis";
	for (const sentence of claims.split(/[。；！？]/)) {
		if (!/止损|止盈|支撑位|压力位|买点|卖点|放弃抄底|加仓|清仓|减仓|离场|卖出|买入|入场|出局/.test(sentence)) continue;
		if (facts.some((f, i) => /^(?:low|high|high_52week|low_52week)$/.test(f.field) &&
			(sentence.includes("{{" + (i + 1) + "}}") || sentence.includes("{{指标" + (i + 1) + "}}") ||
				/(?:今日|今天|当日|日内|盘中)(?:最)?[高低][点价]/.test(sentence)))) return "price_basis";
	}
}
