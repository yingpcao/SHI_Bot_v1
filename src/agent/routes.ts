import { Type, type Static } from "typebox";
import { isDate } from "../core/config.ts";
import { parseTable } from "./market/table.ts";
import { extractSymbols, type createMarketReader, type MarketCall } from "./market/reader.ts";
import { normalizeCode, type WestockToolName } from "./market/tools.ts";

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

export type Plan = Static<typeof planSchema>;
type Venue = "hs" | "hk" | "us" | "other";
export function venue(code: string): Venue {
	if (/^(sh|sz|bj)/.test(code)) return "hs";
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
	if (plan.kind === "decision") batch("tunmeng_market_quotes", {}, symbols, 20);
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
			if (group === "hs") views("tunmeng_events_risk", ["risk"], codes, 4);
			batch("tunmeng_news", { limit: 12 }, codes, 6);
			batch("tunmeng_market_history", { view: "kline", period: "day", limit: 60 }, peers, 6);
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
	if (has("drawdown") && venues.includes("hs")) add("tunmeng_market", { views: ["trade", "updown", "changedist"] });
	if (has("income") && venues.includes("hs")) add("tunmeng_macro", { indicators: ["cn_term_spread", "cn_premium_value"] });
	if (has("catalyst") || plan.window) {
		const start = plan.window?.start ?? today;
		const end = plan.window?.end;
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

export function sectorCalls(plan: Plan, codes: string[]): MarketCall[] {
	if (!plan.scenes.includes("valuation") || !codes.length) return [];
	return [
		{ tool: "tunmeng_sector_chain", params: { view: "valuation", codes: codes.slice(0, 10) } },
		{ tool: "tunmeng_sector_chain", params: { view: "forecast", codes: codes.slice(0, 10) } },
	];
}

export async function readPlanEvidence(plan: Plan, date: string, market: ReturnType<typeof createMarketReader>, signal?: AbortSignal) {
	const primary = await market.batch(planCalls(plan, date), signal);
	const profiles = market.evidence.filter(item => item.usable && item.tool === "tunmeng_fundamentals" && item.view === "profile" &&
		item.codes.some(code => venue(code) === "hs"));
	const sectorCode = /^(?:(?:sw[123]|area|style|indus)_)?pt/i;
	const sectors = new Set(profiles.flatMap(item => extractSymbols(item.text)).filter(code => sectorCode.test(code)));
	if (plan.scenes.includes("valuation") && !sectors.size) {
		const names = new Set(profiles.flatMap(item => parseTable(item.text).flatMap(row =>
			Object.entries(row).filter(([key, value]) => /行业|industry/i.test(key) && /^[\p{L}\d&·（）() -]{2,38}$/u.test(value)).map(([, value]) => value))));
		const lookups: MarketCall[] = [...names].slice(0, 4).map(keyword => ({ tool: "tunmeng_market_search", params: { keyword, types: ["sector"] } }));
		await market.batch(lookups, signal);
		for (const item of market.evidence.filter(item => item.usable && item.tool === "tunmeng_market_search" && names.has(item.keyword ?? ""))) {
			const matches = parseTable(item.text).filter(row => row.name?.trim() === item.keyword &&
				/申万(?:一级|二级)/.test(row.sectorCategory ?? "") && sectorCode.test(row.code ?? ""));
			if (matches.length === 1) sectors.add(normalizeCode(matches[0].code));
		}
	}
	const sector = await market.batch(sectorCalls(plan, [...sectors]), signal);
	const gap = plan.scenes.includes("valuation") && !sector ? "所属板块代码仍未唯一核定，可继续搜索后补查板块估值和申万预测。" : "";
	const unsupported = plan.kind === "decision" && plan.codes.some(code => venue(code) === "other")
		? "部分标的超出场景工具覆盖市场。按实际可查询能力回答并逐项保留缺口。" : "";
	return [primary, sector, gap, unsupported].filter(Boolean).join("\n\n");
}
