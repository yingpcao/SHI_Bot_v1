import { Type, type Static } from "typebox";
import { entryQuestion } from "./entry-intent.ts";
import { isDate } from "../core/config.ts";
import { parseTable } from "./market/table.ts";
import { extractSymbols, type createMarketReader, type MarketCall } from "./market/reader.ts";
import { isAShareStock, normalizeCode, type WestockToolName } from "./market/tools.ts";

const choice = <T extends string>(...values: T[]) => Type.Unsafe<T>({ anyOf: values.map(value => Type.Literal(value)) });
export const SCENARIOS = ["timing", "valuation", "drawdown", "income", "catalyst", "etf"] as const;
export const planSchema = Type.Object({
	kind: choice("direct", "decision"),
	scenes: Type.Array(choice(...SCENARIOS), { maxItems: 6, uniqueItems: true }),
	codes: Type.Array(Type.String({ maxLength: 24 }), { maxItems: 20 }),
	benchmarks: Type.Optional(Type.Array(Type.String({ maxLength: 24 }), { maxItems: 4 })),
	time: choice("current", "historical_quote", "frozen", "hindsight"),
	date: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
	window: Type.Optional(Type.Object({
		start: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
		end: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
	}, { additionalProperties: false })),
	calendarMarkets: Type.Optional(Type.Array(choice("hs", "hk", "us"), { maxItems: 3, uniqueItems: true })),
}, { additionalProperties: false });

// The host binds the requested horizon. A mixed question keeps its decision profile.
export type Plan = Static<typeof planSchema> & { movement?: "today" | "recent"; compare?: "today" | "recent"; quickMovement?: boolean; expandMovement?: boolean };
export function asksTrade(question: string) {
	if (entryQuestion(question)) return true;
	const action = question.replace(/\s/g, "")
		.replace(/(?:不问|不谈|不考虑|不需要|不用|不要|无需)(?:给|讨论|分析|判断|说)?(?:是否|要不要)?(?:买卖|操作|交易|估值|持有|减仓|卖出|离场|抛售)(?:建议)?|(?:融资|主力|资金|机构|北向)(?:净)?买入/g, "");
	return /买[吗么入点不]|能买|要买|能买吗|该买|想买|值得买|能上车|卖[吗么出点不了掉]|该卖|加仓|减仓|建仓|补仓|清仓|持有|还拿|止损|止盈|操作|追高|能追|抄底|估值|贵不贵|便宜吗|值不值|合理价|目标价多少|明天会|接下来会/.test(action) ||
		/(?:我|要不要|需不需要|该不该|是否|要|该|能否|可以|建议|不如|先)(?:现在|暂时|提前|先)?(?:抛[了掉出]?|离场|出掉|撤了?|跑了?|躲一躲)|(?:抛了?|离场|出掉|撤|跑)(?:吗|不[抛撤跑]|躲一躲)/.test(action);
}
const intradayPath = /先跌后涨|先涨后跌|冲高(?:又|后)?回落|探底(?:后)?回升|低开高走|高开低走|拉升|跳水|翻红|翻绿|过山车|V[型形]反弹/i;
export function movementKind(plan: Plan, question: string) {
	return plan.movement === "recent" ? "D3" : intradayPath.test(question) ? "D2" : "D1";
}

// The short path must account for the entire request. Extra questions and
// explicit benchmarks, dates or trading instructions stay with the SDK.
export function quickMovementPlan(code: string, name: string | undefined, question: string, date: string): Plan | undefined {
	if (!isAShareStock(code) || /还会|会不会|接下来|可能|预计|预测|以后|后续/.test(question)) return;
	const text = question.replace(/\s/g, "");
	const plan = movementPlan({ codes: [code], time: "current", kind: "direct", scenes: [] }, text, date);
	if (plan.movement !== "today" || movementKind(plan, text) !== "D1" || !/[涨跌]/.test(text) ||
		!/为何|为什么|为啥|怎么|原因|归因|解读|什么情况/.test(text)) return;
	const rest = text.replace(name || code, "").replace(code, "").replace(code.slice(2), "")
		.replace(/A股|请问|帮我|我问的是|我说的是|请|查询|分析|解读|一下|看下|看看|今天|今日|它|这只股票|该股|当前|目前|现在|最新|股价|报价|现价|价格|多少钱|多少|如何|为何|为什么|为啥|怎么回事|怎么|突然|这么多?|那么多?|大幅|(?:什么)?原因|归因|什么情况|[了呢吗的是价会上下涨跌大暴又还，,。？！?!]/gi, "");
	if (!rest) return { ...plan, quickMovement: true };
}

// An explicit data lookup, a discussion of profits, and a price-move explanation are different requests.
export function movementPlan(plan: Plan, question: string, today: string, card?: Plan["movement"]): Plan {
	if (plan.time !== "current" || !plan.codes.length) return plan;
	const text = question.replace(/\s/g, "");
	const why = /为何|为什么|为啥|怎么回事|怎么了|怎么走的|怎么[上下大暴]?[涨跌]|原因|归因|解读|复盘|分析一下|怎么看|什么情况|什么消息|什么影响|怎么突然|发生了什么/.test(text);
	const path = intradayPath.test(text);
	const stock = /涨|跌|走势|波动|异动|盘面|股价|回撤|反弹|回升|走强|走弱|大盘|板块|跑赢|跑输/.test(text);
	const data = /只(?:想|要)?(?:看|查|问|给|报).{0,6}(?:股价|行情|价格|报价|涨跌幅)|涨了多少|跌了多少|涨跌幅多少|现价多少/.test(text) && !why;
	const trade = asksTrade(text);
	if (data && !trade) return { ...plan, kind: "direct", scenes: [] };
	const financial = /营收|收入|利润|业绩|毛利率|股息|分红|净利/.test(text) && !/股价|盘面|板块/.test(text);
	const review = why || /盘面|跟着.*走|跑赢|跑输|走势如何/.test(text) || plan.kind === "direct" && plan.scenes.includes("drawdown");
	if (!card && !path && (!stock || financial || !review)) {
		if (trade && plan.kind === "direct" && /抛|离场|出掉|卖掉|先撤|先跑|躲一躲/.test(text))
			return { ...plan, kind: "decision", scenes: ["timing", "valuation"] };
		return plan;
	}
	const horizon = card ?? (plan.window && plan.window.start < (plan.window.end ?? today) ||
		!/今天|今日|早盘|午后|盘中/.test(text) && /近期|最近|这波|这几天|这周|本周|上周|本月|近[一二三四五六七八九十两\d]+[个交易]*[天日周月]/.test(text) ? "recent" : "today");
	if (trade) {
		const scenes = new Set<Plan["scenes"][number]>([...plan.scenes, "drawdown"]);
		if (plan.kind === "direct" || scenes.size === 1) { scenes.add("timing"); scenes.add("valuation"); }
		return { ...plan, kind: "decision", scenes: [...scenes], compare: horizon };
	}
	if (plan.window && (plan.window.start > today || (plan.window.end ?? today) > today))
		throw new Error("走势复盘只使用截至本次提问日的资料。");
	return { ...plan, kind: "direct", scenes: ["drawdown"], movement: horizon };
}

type Venue = "hs" | "hk" | "us" | "other";
export function venue(code: string): Venue {
	if (/^(sh|sz|bj|(?:(?:sw[123]|area|style|indus)_)?pt)/.test(code)) return "hs";
	if (code.startsWith("hk")) return "hk";
	if (code.startsWith("us")) return "us";
	return "other";
}

export function normalizePlan(plan: Plan, today: string): Plan {
	const codes = [...new Set(plan.codes.map(normalizeCode))];
	const benchmarks = [...new Set(plan.benchmarks?.map(normalizeCode))].filter(code => !codes.includes(code));
	if (plan.kind === "decision" && (!plan.scenes.length || !codes.length)) throw new Error("决策咨询须先核定标的和至少一个场景。若标的不明，请澄清。");
	if (plan.time !== "current" && (!plan.date || !isDate(plan.date) || plan.date > today)) throw new Error("历史查询须提供有效且不晚于今天的日期。");
	if (plan.window && (!isDate(plan.window.start) || (plan.window.end && (!isDate(plan.window.end) || plan.window.end < plan.window.start))))
		throw new Error("催化窗口日期无效，起日不得晚于止日。");
	return { ...plan, codes, benchmarks };
}

export function planCalls(plan: Plan, today: string): MarketCall[] {
	const calls: MarketCall[] = [];
	const add = (tool: WestockToolName, params: Record<string, unknown>) => calls.push({ tool, params });
	const batch = (tool: WestockToolName, params: Record<string, unknown>, codes: string[], limit: number) => {
		for (let index = 0; index < codes.length; index += limit) add(tool, { ...params, codes: codes.slice(index, index + limit) });
	};
	const views = (tool: WestockToolName, names: string[], codes: string[], limit = 10) => {
		for (const view of names) batch(tool, { view }, codes, limit);
	};
	const symbols = [...plan.codes, ...(plan.benchmarks ?? [])];
	const scenes = new Set(plan.scenes);
	const venues = [...new Set(plan.codes.map(venue))];
	const markets = [...new Set([...venues.filter(market => market !== "other"), ...(plan.calendarMarkets ?? [])])];
	const has = (...names: Plan["scenes"]) => names.some(name => scenes.has(name));
	if (plan.time === "frozen") return calls;
	if (plan.time === "historical_quote") {
		for (const market of markets) add("tunmeng_events_risk", { view: "trade_calendar", date: plan.date, market });
		batch("tunmeng_market_quotes", { date: plan.date }, symbols, 20);
		return calls;
	}
	const through = plan.movement && plan.window?.end;
	if (plan.kind === "decision" || plan.movement) batch("tunmeng_market_quotes", through && through < today ? { date: through } : {}, symbols, 20);
	for (const group of venues) {
		const codes = plan.codes.filter(code => venue(code) === group);
		if (group === "other") continue;
		const peers = [...codes, ...(plan.benchmarks ?? []).filter(code => venue(code) === group)];
		if (has("timing", "etf")) batch("tunmeng_market_history", { view: "kline", period: "day", limit: 60 }, peers, 6);
		if (has("timing")) {
			batch("tunmeng_market_history", { view: "technical", period: "day", limit: 60 }, peers, 6);
			views("tunmeng_capital", group === "us" ? ["short"] : group === "hk" ? ["flow"] : ["flow", "chip"], codes);
		}
		if (has("valuation")) {
			batch("tunmeng_fundamentals", { view: "finance", fields: "core" }, codes, 10);
			views("tunmeng_fundamentals", ["profile"], codes);
			views("tunmeng_expectations", group === "us" ? ["rating", "report_list"] : ["consensus", "rating", "report_list"], codes);
		}
		if (has("drawdown")) {
			views("tunmeng_events_risk", ["notice_list"], codes);
			if (plan.movement) {
				if (plan.quickMovement) {
					batch("tunmeng_news", { limit: 8, through: today }, codes, 6);
					continue;
				}
				// Keep the endpoint and each benchmark in the excerpt. Five sessions need the preceding close.
				const limit = plan.movement === "today" ? 2 : 6;
				const end = plan.window?.end ?? today;
				const range = plan.window ? { start: plan.window.start, limit: 120 } : { limit };
				// Mixing an index into a stock batch would disable corporate-action adjustments for every stock.
				const history = { view: "kline", period: "day", ...range, end };
				batch("tunmeng_market_history", history, peers.filter(isAShareStock), plan.window ? 1 : 2);
				batch("tunmeng_market_history", history, peers.filter(code => !isAShareStock(code)), plan.window ? 1 : 2);
				batch("tunmeng_news", { limit: plan.movement === "today" ? 8 : 20, through: end }, codes, 6);
			} else {
				if (group === "hs") views("tunmeng_events_risk", ["risk"], codes, 4);
				batch("tunmeng_news", { limit: 12 }, codes, 6);
				batch("tunmeng_market_history", { view: "kline", period: "day", limit: 60 }, peers, 6);
			}
		}
		if (has("income")) {
			batch("tunmeng_fundamentals", { view: "dividend", include_pending: true }, codes, 10);
			batch("tunmeng_fundamentals", { view: "finance", fields: "core", statement: "cashflow" }, codes, 10);
			if (group !== "us") views("tunmeng_fundamentals", ["buyback"], codes);
		}
		if (has("catalyst")) views("tunmeng_fundamentals", ["disclosure"], codes);
		if (group === "hs" && has("etf")) {
			views("tunmeng_etf", ["overview", "holdings", "profile"], codes.filter(code => /^(sh|sz)/.test(code)));
		}
	}
	if (has("drawdown") && venues.includes("hs") && !plan.quickMovement) {
		const end = plan.movement && (plan.window?.end ?? today);
		add("tunmeng_market", end ? { date: end, views: ["trade", "updown"] } : { views: ["trade", "updown", "changedist"] });
	}
	if (has("income") && venues.includes("hs")) add("tunmeng_macro", { indicators: ["cn_term_spread", "cn_premium_value"] });
	if (has("catalyst") || plan.window || plan.movement) {
		const start = plan.window?.start ?? today;
		const end = plan.window?.end ?? (plan.movement && plan.window ? today : undefined);
		for (const market of markets) {
			add("tunmeng_events_risk", { view: "trade_calendar", market, ...(end ? { start, end } : { date: start }) });
			if (has("catalyst")) {
				add("tunmeng_events_risk", { view: "calendar", market, date: start, limit: 20 });
				if (end && end !== start) add("tunmeng_events_risk", { view: "calendar", market, date: end, limit: 20 });
			}
		}
	}
	return [...new Map(calls.map(call => [JSON.stringify(call), call])).values()];
}

export function thesisCalls(codes: string[]): MarketCall[] {
	return [
		{ tool: "tunmeng_market_quotes", params: { codes } },
		{ tool: "tunmeng_fundamentals", params: { codes, view: "finance", fields: "core", limit: 1 } },
		{ tool: "tunmeng_fundamentals", params: { codes, view: "disclosure" } },
		{ tool: "tunmeng_events_risk", params: { codes, view: "notice_list" } },
		{ tool: "tunmeng_news", params: { codes, limit: 5 } },
	];
}

export function sectorCalls(plan: Plan, codes: string[]): MarketCall[] {
	if (!plan.scenes.includes("valuation") || !codes.length) return [];
	return [
		{ tool: "tunmeng_sector_chain", params: { view: "valuation", codes: codes.slice(0, 10) } },
		{ tool: "tunmeng_sector_chain", params: { view: "forecast", codes: codes.slice(0, 10) } },
	];
}

export async function readPlanEvidence(plan: Plan, date: string, market: ReturnType<typeof createMarketReader>, signal?: AbortSignal, brief = false,
	coveredByBaseline?: (primary: Promise<string>) => Promise<boolean>) {
	const { codes } = plan;
	// Resolve the industry as soon as the profile arrives, without waiting for the
	// other reads. Explicit requests for forecasts and detailed history use the full route.
	const primary = brief ? market.batch([
		{ tool: "tunmeng_market_quotes", params: { codes } },
		{ tool: "tunmeng_fundamentals", params: { codes, view: "finance", fields: "core", limit: 1 } },
		{ tool: "tunmeng_market_history", params: { codes, view: "technical", period: "day", limit: 60 } },
		{ tool: "tunmeng_capital", params: { codes, view: "flow" } },
		{ tool: "tunmeng_events_risk", params: { codes, view: "notice_list" } },
	], signal) : market.batch(planCalls(plan, date), signal);
	if (brief && coveredByBaseline && await coveredByBaseline(primary)) return primary;
	if (brief) await market.read("tunmeng_fundamentals", { codes, view: "profile" }, signal);
	else await primary;
	const profiles = market.evidence.filter(item => item.usable && item.tool === "tunmeng_fundamentals" && item.view === "profile")
		.flatMap(item => parseTable(item.text).filter(row => item.codes.includes(row.code) &&
			plan.codes.includes(row.code) && isAShareStock(row.code)));
	const sectorCode = /^(?:(?:sw[123]|area|style|indus)_)?pt/i;
	const sectors = new Set(profiles.flatMap(row => extractSymbols(row.industryCode || row.sectorCode || "")).filter(code => sectorCode.test(code)));
	if (plan.scenes.includes("valuation") && !sectors.size) {
		const names = new Set(profiles.flatMap(row =>
			Object.entries(row).filter(([key, value]) => /^(?:所属行业|行业|industry)$/i.test(key) && /^[\p{L}\d&·（）() -]{2,38}$/u.test(value)).map(([, value]) => value)));
		const lookups: MarketCall[] = [...names].slice(0, 4).map(keyword => ({ tool: "tunmeng_market_search", params: { keyword, types: ["sector"] } }));
		await market.batch(lookups, signal);
		for (const item of market.evidence.filter(item => item.usable && item.tool === "tunmeng_market_search" && names.has(item.keyword ?? ""))) {
			const matches = parseTable(item.text).filter(row => row.name?.trim() === item.keyword &&
				/申万(?:一级|二级)/.test(row.sectorCategory ?? "") && sectorCode.test(row.code ?? ""));
			if (matches.length === 1) sectors.add(normalizeCode(matches[0].code));
		}
	}
	// Let the verifier use the exact same industry rows as the valuation route.
	// Never promote an industry or replace a benchmark selected by the user.
	if (plan.scenes.includes("valuation") && sectors.size)
		plan.benchmarks = [...new Set([...plan.benchmarks ?? [], ...sectors])].slice(0, 4);
	const calls = sectorCalls(plan, [...sectors].filter(c => plan.benchmarks?.includes(c)));
	const sector = await market.batch(brief ? calls.filter(c => c.params.view === "valuation") : calls, signal);
	const gap = plan.scenes.includes("valuation") && !sector ? "所属板块代码仍未唯一核定，可继续搜索后补查板块估值和申万预测。" : "";
	const unsupported = plan.kind === "decision" && plan.codes.some(code => venue(code) === "other")
		? "部分标的超出场景工具覆盖市场。按实际可查询能力回答并逐项保留缺口。" : "";
	return [await primary, sector, gap, unsupported].filter(Boolean).join("\n\n");
}
