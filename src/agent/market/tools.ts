import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TObject, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { isDate, today } from "../../core/config.ts";
import { queryWestock, WestockReadError, readIssue, issueResult, type ReadIssue } from "./cli.ts";
import { parseTable } from "./table.ts";

const marketViews = ["trade", "updown", "rotation", "summary", "interval", "technical", "margin", "valuation", "changedist"] as const;
const searchTypes = ["stock", "etf", "bond", "sector", "index", "futures", "forex"] as const;
const choice = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ anyOf: values.map(value => Type.Literal(value)) });
const dayParam = Type.String({ description: "北京时间日期 YYYY-MM-DD" });
const chinaDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short" });

const codesParam = (maxItems: number, hint = "") =>
	Type.Array(Type.String({ maxLength: 24 }), {
		minItems: 1,
		maxItems,
		description:
			`带市场前缀的 WeStock 代码（支持批量，优先使用已核定代码，不猜交易所）：` +
			`A股/指数/ETF/可转债如 sh600519、sz000786、bj430047、sh510300、sh113052；` +
			`港股/指数如 hk00700、hkHSI；美股/指数如 usAAPL、us.IXIC；` +
			`日韩如 t7203、ks005930；板块如 pt01801080；外盘期货如 fuGC、hf_CAD、r_hdHSImain；外汇如 fxCNH、fxHKDCNY。${hint}`,
	});

const marketCodeRegex = new RegExp(
	"^(?:" +
		"(?:sh|sz|bj)\\d{6}" +
		"|hk(?:\\d{5}|[a-z][a-z0-9]{1,12})" +
		"|us\\.?[a-z][a-z0-9.\\-]{0,14}" +
		"|t\\d{4}" +
		"|(?:ks|kq)\\d{6}" +
		"|(?:(?:sw[123]|area|style|indus)_)?pt[a-z0-9]{4,16}" +
		"|fu[a-z0-9]{1,12}" +
		"|hf_[a-z0-9]{1,12}" +
		"|r_hd[a-z0-9]{1,16}" +
		"|fx[a-z]{3,10}" +
	")$",
	"i",
);

export const isAShareStock = (code: string) => /^(?:sh(?:60|68)|sz(?:00|30)|bj\d{2})\d{4}$/i.test(code);
const isAShareCode = (code: string) => /^(?:sh|sz|bj)\d{6}$/i.test(code);
const isHuShenCode = (code: string) => /^(?:sh|sz)\d{6}$/i.test(code);
const isConvertibleBond = (code: string) => /^(?:sh(?:11|13)|sz12)\d{4}$/i.test(code);
const isHkCode = (code: string) => /^hk/i.test(code);
const isUsCode = (code: string) => /^us/i.test(code);
const isUsIndex = (code: string) => /^us\./i.test(code);
const isJpKrCode = (code: string) => /^(?:t\d{4}|(?:ks|kq)\d{6})$/i.test(code);
const isSectorCode = (code: string) => /^(?:(?:sw[123]|area|style|indus)_)?pt/i.test(code);
const isFxCode = (code: string) => /^fx/i.test(code);
const isFuturesCode = (code: string) => /^(?:fu|hf_|r_hd)/i.test(code);

function checkedDay(day: string, allowFuture = false) {
	if (!isDate(day) || (!allowFuture && day > today())) {
		throw new WestockReadError(
			"arguments",
			allowFuture ? "日期格式必须为 YYYY-MM-DD" : "日期必须是今天或过去的 YYYY-MM-DD",
		);
	}
	return day;
}

/** Preserve the explicitly supplied market. Bare six-digit identifiers are deliberately not guessed. */
function marketSymbol(value: string): string {
	const hongKong = /^(\d{5})\.HK$/i.exec(value.trim());
	if (hongKong) return "hk" + hongKong[1];
	const suffix = /^(\d{6})\.(SH|SZ|BJ)$/i.exec(value.trim());
	if (suffix) return suffix[2].toLowerCase() + suffix[1];
	const prefix = /^(sh|sz|bj)(\d{6})$/i.exec(value.trim());
	return prefix ? prefix[1].toLowerCase() + prefix[2] : value.trim();
}

export function normalizeCode(raw: string): string {
	const code = marketSymbol(raw.trim());
	if (!marketCodeRegex.test(code)) {
		throw new WestockReadError(
			"arguments",
			`代码 "${raw}" 格式无效，请提供带市场前缀的 WeStock 代码或先调用 tunmeng_market_search 搜索。`,
		);
	}
	if (/^(?:sh|sz|bj|ks|kq|t)/i.test(code)) return code.toLowerCase();
	if (/^(?:hk|us|fx)/i.test(code)) return code.slice(0, 2).toLowerCase() + code.slice(2).toUpperCase();
	if (/^pt/i.test(code)) return "pt" + code.slice(2).toUpperCase();
	if (/^(?:sw[123]|area|style|indus)_pt/i.test(code)) {
		const idx = code.indexOf("_");
		return code.slice(0, idx).toLowerCase() + "_pt" + code.slice(idx + 3).toUpperCase();
	}
	if (/^fu/i.test(code)) return "fu" + code.slice(2).toUpperCase();
	if (/^hf_/i.test(code)) return "hf_" + code.slice(3).toUpperCase();
	if (/^r_hd/i.test(code)) return "r_hd" + code.slice(4);
	return code;
}

function checkedCodes(codes: string[], limit: number): string[] {
	if (!codes.length || codes.length > limit) {
		throw new WestockReadError("arguments", `单次查询代码数须在 1 至 ${limit} 只之间（当前 ${codes.length} 只）。`);
	}
	return [...new Set(codes.map(normalizeCode))];
}

async function westock(args: string[], timeoutMs = 25_000) {
	return queryWestock(args, timeoutMs);
}

function evidence(label: string, output: string, marketDate?: string, issue?: ReadIssue) {
	const maxChars = 16_000;
	const body = output.length > maxChars ? output.slice(0, maxChars) + "\n\n（以上为摘录，后续内容已截断）" : output;
	return {
		content: [{
			type: "text" as const,
			text: `来源：WeStock｜${label}\n\n${body || "数据不足：查询无可用记录。"}${issue ? "\n" + JSON.stringify({ readIssue: issue }) : ""}`,
		}],
		details: { ...(marketDate ? { marketDate } : {}), ...(issue ? { readIssue: issue } : {}) },
	};
}

const emptyRead = (tool: string) =>
	readIssue("READ_EMPTY", tool, "该来源未返回匹配日期的记录。可重试一次；仍无记录时保留缺口，不能以最新数据替代。", "retry_once");

function compactTable(rows: Record<string, string>[], fields: string[]) {
	if (!rows.length) return "";
	const columns = fields.filter(field => rows.some(row => row[field]?.trim()));
	if (!columns.length) return "";
	const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
	return [
		line(columns),
		line(columns.map(() => "---")),
		...rows.map(row => line(columns.map(field => row[field] || "-"))),
	].join("\n");
}

// 补全投顾常用的估值、市值、52周高低与多周期涨跌幅字段
const quoteFields = [
	"code", "name", "price_currency", "time", "price", "prev_close", "open", "high", "low",
	"change_percent", "amount", "amount_亿元", "volume_ratio", "turnover_rate",
	"pe_ratio", "pe_fwd", "pe_lyr", "pb_ratio", "dividend_ratio_ttm", "dividend_ttm", "eps_ttm",
	"total_market_cap", "circulating_market_cap", "high_52week", "low_52week",
	"chg_5d", "chg_10d", "chg_20d", "chg_60d", "chg_ytd", "lot", "outer_volume", "inner_volume",
];

const historyFields = ["date", "open", "last", "close", "high", "low", "volume", "amount", "exchange", "change_pct"];

// 同时兼容 dot 展平字段（CLI v1.x 实际输出）与旧版裸字段名，防止指标列被静默丢弃
const technicalFields = [
	"date", "period", "closePrice",
	"ma.MA_5", "ma.MA_10", "ma.MA_20", "ma.MA_60", "ma.MA_120", "ma.MA_250",
	"macd.DIF", "macd.DEA", "macd.MACD",
	"kdj.KDJ_K", "kdj.KDJ_D", "kdj.KDJ_J",
	"rsi.RSI_6", "rsi.RSI_12", "rsi.RSI_24",
	"boll.BOLL_UPPER", "boll.BOLL_MID", "boll.BOLL_LOWER",
	"MA_5", "MA_10", "MA_20", "MA_60", "DIF", "DEA", "MACD", "RSI_6", "RSI_12", "BOLL_UPPER", "BOLL_MID", "BOLL_LOWER",
];

async function stockQuotes(codes: string[], date?: string) {
	if (!codes.length) return { output: "", matched: false };
	const raw = await westock(["quote", codes.join(","), ...(date ? ["--date", date] : [])]);
	// 单只可转债返回竖排「项目/内容」表，直接原样保留转债维度（转股溢价率/双低/强赎触发价等）
	if (codes.length === 1 && isConvertibleBond(codes[0]) && !raw.includes("| code |")) {
		return { output: raw, matched: raw.trim().length > 0 };
	}
	const rows = parseTable(raw).filter(row => codes.some(code => code.toLowerCase() === row.code?.toLowerCase()));
	const accepted = rows.filter(row => !date || row.time?.startsWith(date)).map(row => {
		const amount = Number(row.amount?.replaceAll(",", ""));
		return isAShareCode(row.code) && Number.isFinite(amount) && amount > 0
			? { ...row, amount_亿元: (amount / 100_000_000).toFixed(2) }
			: row;
	});
	const gaps = codes.filter(code => !accepted.some(row => row.code.toLowerCase() === code.toLowerCase()));
	return {
		output: [
			compactTable(accepted, quoteFields),
			gaps.length ? `数据不足：${gaps.join("、")} 未返回${date ? ` ${date} 的同日行情` : "可用报价"}。` : "",
		].filter(Boolean).join("\n\n"),
		matched: accepted.length > 0,
	};
}

async function fxQuotes(codes: string[], date?: string) {
	if (!codes.length) return "";
	if (!date) return await westock(["quote", codes.join(",")]);
	const daysBack = Math.round((Date.parse(today()) - Date.parse(date)) / 86_400_000);
	const limit = String(Math.min(250, Math.max(10, daysBack + 5)));
	const results = await Promise.all(codes.map(async code => {
		try {
			const raw = await westock(["kline", code, "--period", "day", "--limit", limit]);
			const row = parseTable(raw).find(row => row.date === date);
			const close = row?.last ?? row?.close;
			if (close && Number(close) > 0) return { row: { code, date, close } };
		} catch (error) {
			return { gap: `${code} 查询失败：${(error as Error).message}。` };
		}
		return { gap: `${code} 未返回 ${date} 日线。` };
	}));
	const rates = compactTable(results.flatMap(result => result.row ? [result.row] : []), ["code", "date", "close"]);
	const gaps = results.flatMap(result => result.gap ? [result.gap] : []);
	const timing = date === today() ? "当日外汇日线最新值，收盘待核实" : "外汇日线收盘";
	return [rates && `${timing}（供应商报价，非官方定盘，也不保证与股市收盘同步）\n${rates}`, ...gaps].filter(Boolean).join("\n\n");
}

type WestockDetails = { marketDate?: string; readIssue?: ReadIssue };
export type WestockResult = Awaited<ReturnType<ToolDefinition<TSchema, WestockDetails>["execute"]>>;

interface WestockTool<Name extends string = string> {
	name: Name;
	label: string;
	description: string;
	parameters: TSchema;
	prepareArguments(raw: unknown): unknown;
	prepare(raw: unknown): { params: Record<string, unknown>; execute(): Promise<WestockResult> } | undefined;
}

/** Decode transport wrappers only where the declared schema expects that type. No inferred fields. */
function prepareTypedArguments(schema: TSchema, raw: unknown): unknown {
	const visit = (shape: any, input: unknown, depth = 0): any => {
		if (depth > 40) throw new Error("工具参数嵌套过深");
		let value = input;
		const branches = shape.anyOf ?? shape.oneOf;
		const shapes = branches ?? [shape];
		if (typeof value === "string" && shapes.some((s: any) => s.type === "object" || s.type === "array")) {
			// A plain text quote stays text; only actual JSON containers can be transport wrappers.
			try {
				let decoded: unknown = JSON.parse(value);
				if (typeof decoded === "string" && /^[\[{]/.test(decoded.trim())) decoded = JSON.parse(decoded);
				if (decoded && typeof decoded === "object") value = decoded;
			} catch { /* Strict schema validation reports invalid wrappers without guessing. */ }
		}
		if (branches) {
			const discriminated = value && typeof value === "object" && !Array.isArray(value)
				? branches.find((s: any) => s.properties?.status && s.properties.status.const === (value as any).status) : undefined;
			if (discriminated) return visit(discriminated, value, depth + 1);
			for (const branch of branches) {
				const prepared = visit(branch, value, depth + 1);
				if (Value.Check(branch, prepared)) return prepared;
			}
			if (typeof input === "string" && branches.some((branch: any) => branch.type === "string" && Value.Check(branch, input))) return input;
			return value;
		}
		if (shape.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
			return Object.fromEntries(Object.entries(value).map(([key, item]) => {
				if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("工具参数包含无效字段");
				return [key, shape.properties?.[key] ? visit(shape.properties[key], item, depth + 1) : item];
			}));
		}
		if (shape.type === "array" && Array.isArray(value)) return value.map(item => visit(shape.items, item, depth + 1));
		if ((shape.type === "integer" || shape.type === "number") && typeof value === "string" &&
			/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value.trim())) {
			const number = Number(value);
			if (Number.isFinite(number) && (shape.type !== "integer" || Number.isInteger(number))) return number;
		}
		if (shape.type === "boolean" && (value === "true" || value === "false")) return value === "true";
		return value;
	};
	return visit(schema, structuredClone(raw));
}

function defineWestockTool<Name extends string, Schema extends TObject>(definition: {
	name: Name;
	label: string;
	description: string;
	parameters: Schema;
	query(params: Static<Schema>): Promise<WestockResult>;
}): WestockTool<Name> {
	const { name, label, description, parameters, query } = definition;
	const prepareArguments = (raw: unknown): unknown => {
		const params: unknown = prepareTypedArguments(parameters, raw);
		if (params && typeof params === "object" && "codes" in params && Array.isArray(params.codes)) {
			params.codes = params.codes.map((code: unknown) => typeof code === "string" ? marketSymbol(code) : code);
		}
		return params;
	};
	return {
		name, label, description, parameters, prepareArguments,
		prepare(raw) {
			const params = prepareArguments(raw);
			if (!Value.Check(parameters, params)) return;
			return {
				params,
				async execute() {
					try { return await query(params); }
					catch (error) {
						if (error instanceof WestockReadError) return issueResult(error.issue(name));
						throw error;
					}
				},
			};
		},
	};
}

// Private input for the comparison tool. Never excerpt a minute series before aligning it.
// The SDK registration has no price, date or symbol arguments, those come from the authorized plan.
export const minuteInput = defineWestockTool({
	name: "tunmeng_movement_compare",
	label: "WeStock 当日分时对照", description: "按本轮计划读取同日不复权分钟线。",
	parameters: Type.Object({ codes: codesParam(6), date: dayParam }, { additionalProperties: false }),
	async query({ codes, date }) {
		const list = checkedCodes(codes, 6);
		const day = checkedDay(date);
		const text = await westock(["kline", list.join(","), "--period", "m1", "--start", day, "--end", day], 30_000);
		return { content: [{ type: "text", text }], details: { marketDate: day } };
	},
});

export const WESTOCK_TOOLS = [
	// 1. 大盘收盘、风格与涨跌分布
	defineWestockTool({
		name: "tunmeng_market",
		label: "WeStock 大盘画像与涨跌分布",
		description:
			"查询 A 股大盘画像（market-overview）与全市场 11 档涨跌分布（changedist）。" +
			"summary 为 14 维度总评；trade 为三大指数收盘与两市成交额均值；updown 为涨跌停/红绿盘；rotation 为风格轮动；" +
			"valuation 为中证全指估值百分位；changedist 为实时全市场涨跌幅区间分布（忽略历史日期）。",
		parameters: Type.Object({
			date: Type.Optional(dayParam),
			views: Type.Optional(Type.Array(choice(marketViews), { minItems: 1, maxItems: 9 })),
		}),
		async query(params) {
			const views = [...new Set(params.views ?? ["trade", "updown"])];
			const wantDist = views.includes("changedist");
			const overviewViews = views.filter(v => v !== "changedist");
			const date = overviewViews.length ? checkedDay(params.date ?? today()) : undefined;

			const parts: string[] = [];
			let matchedDate: string | undefined;

			if (overviewViews.length && date) {
				const raw = await westock(["market-overview", "--type", overviewViews.join(","), "--date", date]);
				const sections = raw
					.split(/(?=^### )/m)
					.filter(section => section.startsWith("### ") && section.includes(`数据日期 \`${date}\``));
				if (sections.length) {
					parts.push(sections.join("\n"));
					matchedDate = date;
				}
			}

			if (wantDist) {
				const distRaw = await westock(["changedist"]);
				parts.push(`### 全市场涨跌分布（changedist 实时截面，T+1 生效）\n${distRaw}`);
			}

			return evidence(
				`A股大盘数据${date ? `｜请求 ${date}${date === today() ? "（当日是否收盘须核实）" : ""}` : "｜实时截面"}`,
				parts.join("\n\n"),
				matchedDate,
				parts.length ? undefined : emptyRead("tunmeng_market"),
			);
		},
	}),

	// 2. 跨市场批量报价（含估值、52周高低、多周期涨跌幅与转债条款）
	defineWestockTool({
		name: "tunmeng_market_quotes",
		label: "WeStock 跨市场报价",
		description:
			"按同一日期批量查 A 股、港股、美股、日韩股、指数、板块、ETF、可转债、外盘期货与外汇报价。" +
			"直接返回 PE/PB/股息率TTM/总市值/52周高低/近5/10/20/60日涨跌幅（不必用 K 线手算区间涨跌）。" +
			"无日期返回最近快照（严格区分盘中/收盘），各市场沿用本地币种，禁止混用人民币符号。",
		parameters: Type.Object({
			codes: codesParam(20),
			date: Type.Optional(dayParam),
		}),
		async query(args) {
			const codes = checkedCodes(args.codes, 20);
			const date = args.date === undefined ? undefined : checkedDay(args.date);
			const fx = codes.filter(isFxCode);
			if (fx.length > 3) throw new WestockReadError("arguments", "一次最多查询 3 个外汇代码");
			const nonFx = codes.filter(code => !isFxCode(code));
			const [stocks, rates] = await Promise.allSettled([stockQuotes(nonFx, date), fxQuotes(fx, date)]);
			if (!fx.length && stocks.status === "rejected" && stocks.reason instanceof WestockReadError) {
				return issueResult(stocks.reason.issue("tunmeng_market_quotes"));
			}
			const output = [
				stocks.status === "fulfilled" ? stocks.value.output : `数据不足：${stocks.reason.message}。`,
				rates.status === "fulfilled" ? rates.value : `数据不足：${rates.reason.message}。`,
			];
			const timing = date === today() ? "当日行情须核实是否收盘" : "历史交易日行情，核对各市场实际时点";
			return evidence(
				date ? `请求 ${date}｜${timing}｜金额沿用各市场本地币种` : "最近报价快照｜以各行时点与本地币种为准",
				output.filter(Boolean).join("\n\n"),
				stocks.status === "fulfilled" && stocks.value.matched ? date : undefined,
				!fx.length && !(stocks.status === "fulfilled" && stocks.value.matched) ? emptyRead("tunmeng_market_quotes") : undefined,
			);
		},
	}),

	// 3. 连续历史 K 线与技术指标（修复 --fq bfq 与 technical dot 字段，支持周/月线与基准同批）
	defineWestockTool({
		name: "tunmeng_market_history",
		label: "WeStock 历史K线与技术指标",
		description:
			"查询个股（A/港/美）、指数、板块、ETF、可转债的连续历史 K 线或技术指标（MA/MACD/KDJ/RSI/BOLL），支持日/周/月周期。" +
			"涉及买卖时机、趋势、支撑压力或相对强弱时必查（默认近 60 日前复权，基准指数同批传入）。" +
			"日韩股、LME 期货(hf_)及外汇区间不支持此工具；美股指数仅支持日线。",
		parameters: Type.Object({
			codes: codesParam(6),
			view: Type.Optional(choice(["kline", "technical"] as const)),
			period: Type.Optional(choice(["day", "week", "month"] as const)),
			start: Type.Optional(dayParam),
			end: Type.Optional(dayParam),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
			adjustment: Type.Optional(choice(["qfq", "hfq", "bfq", "nofq"] as const)),
		}, { additionalProperties: false }),
		async query(args) {
			const codes = checkedCodes(args.codes, 6);
			if (codes.some(code => isFxCode(code) || isJpKrCode(code) || /^hf_/i.test(code))) {
				throw new WestockReadError(
					"unsupported",
					"历史K线/技术指标不支持外汇区间、日韩股及 LME(hf_) 期货；请改用 tunmeng_market_quotes。",
				);
			}
			const view = args.view ?? "kline";
			const period = args.period ?? "day";
			if (period !== "day" && codes.some(isUsIndex)) {
				throw new WestockReadError("unsupported", "美股指数（us.*）仅支持日K（period=day）。");
			}
			if (codes.length > 1 && codes.some(isFuturesCode)) {
				throw new WestockReadError("arguments", "期货 K 线仅支持单代码查询，请拆分查询。");
			}
			const limit = args.limit ?? (view === "technical" ? 10 : 60);
			if (args.end !== undefined) checkedDay(args.end);
			const end = checkedDay(args.end ?? today());
			const lookbackDays = period === "month" ? limit * 35 + 60 : period === "week" ? limit * 10 + 40 : limit * 2 + 30;
			const start = args.start === undefined
				? new Date(Date.parse(end) - lookbackDays * 86_400_000).toISOString().slice(0, 10)
				: checkedDay(args.start);
			if (start > end) throw new WestockReadError("arguments", "历史行情起日不能晚于截止日");

			// CLI 真实复权参数为 qfq/hfq/bfq；仅 A 股个股适用复权，其余标的强制不复权且不传 --fq
			const rawAdj = args.adjustment === "nofq" ? "bfq" : args.adjustment ?? "qfq";
			if (view === "technical" && args.adjustment !== undefined) {
				throw new WestockReadError("arguments", "复权参数仅用于 K 线，技术指标采用供应商默认口径");
			}
			const canAdjust = view === "kline" && codes.every(isAShareStock);
			const fqArgs = canAdjust ? ["--fq", rawAdj] : [];
			const dateArgs = codes.some(isFuturesCode) ? ["--limit", String(limit)] : ["--start", start, "--end", end, "--limit", String(limit)];

			const raw = await westock([view, codes.join(","), "--period", period, ...dateArgs, ...fqArgs], 30_000);
			const rows = parseTable(raw);
			const fields = view === "kline" ? historyFields : technicalFields;
			const latestRows: Record<string, string>[] = [];
			let includesEnd = false;

			const sections = codes.map(code => {
				const accepted = rows.filter(row => {
					// WeStock uses `symbol` for batch technical results and `code` for K-lines.
					const rowCode = row.code || row.symbol;
					return (rowCode ? rowCode.toLowerCase() === code.toLowerCase() : codes.length === 1) &&
						isDate(row.date) &&
						(codes.some(isFuturesCode) || (row.date >= start && row.date <= end)) &&
						Number(row.last ?? row.close ?? row.closePrice) > 0;
				});
				let ordered = [...new Map(accepted.map(row => [row.date, row])).values()]
					.sort((a, b) => a.date.localeCompare(b.date))
					.slice(-limit);
				if (!ordered.length) {
					return `${code}｜数据不足：${start} 至 ${end} 无可核验的${view === "kline" ? "K线" : "技术指标"}。`;
				}
				let table = compactTable(ordered, fields);
				const fetched = ordered.length;
				while (table.length > Math.floor(12_000 / codes.length) && ordered.length > 1) {
					ordered = ordered.slice(1);
					table = compactTable(ordered, fields);
				}
				includesEnd ||= ordered.some(row => row.date === end);
				const latestRow = ordered.at(-1)!;
				latestRows.push({ ...latestRow, code });
				const latest = latestRow.date;
				return (
					`${code}｜实际样本 ${ordered[0].date} 至 ${latest}｜${ordered.length} 条（${period}，按日期升序）\n` +
					(fetched > ordered.length ? `已取得 ${fetched} 条，展示预算内保留最近 ${ordered.length} 条。\n` : "") +
					(latest < end ? `截至请求日 ${end}，最新可用数据为 ${latest}，未返回之后的交易记录。\n` : "") +
					table
				);
			});

			const basis =
				view === "kline"
					? canAdjust
						? `${rawAdj}（${{ qfq: "前复权", hfq: "后复权", bfq: "不复权" }[rawAdj]}）`
						: "不复权（非A股个股/指数/板块/转债强制不复权）"
					: "供应商推算技术指标（MA/MACD/KDJ/RSI/BOLL）";

			const hasData = latestRows.length > 0;
			// Put the latest readings first so the scene excerpt includes every symbol.
			if (view === "technical" && codes.length > 1 && hasData) {
				sections.unshift("各标的最新可用技术指标\n" + compactTable(latestRows, ["code", ...technicalFields]));
			}
			const result = evidence(
				`历史${view === "kline" ? "K线" : "技术指标"}（${period}）｜请求 ${start} 至 ${end}｜${basis}｜当日未收盘记录不作已确认收盘`,
				sections.join("\n\n"),
				includesEnd ? end : undefined,
				hasData ? undefined : emptyRead("tunmeng_market_history"),
			);
			return {
				...result,
				details: {
					...result.details,
					...(hasData && codes.length === 1 && isAShareCode(codes[0])
						? { researchStock: `${codes[0].slice(2)}.${codes[0].slice(0, 2).toUpperCase()}` }
						: {}),
					history: { start, end, view, period, codes },
				},
			};
		},
	}),

	// 4. 跨类型市场代码搜索（支持多类型逗号并发搜 + 日韩市场独立入口）
	defineWestockTool({
		name: "tunmeng_market_search",
		label: "WeStock 市场代码搜索",
		description:
			"按名称或代码搜索股票（默认覆盖 A/港/美股）、ETF、可转债、板块/概念、指数、外盘期货和外汇代码。" +
			"支持 types 传多个类型一次分组返回（如 ['etf','index','sector']）；日韩股请传 market='jp' 或 'kr'（与 types 互斥）。",
		parameters: Type.Object({
			keyword: Type.String({ minLength: 1, maxLength: 60 }),
			type: Type.Optional(choice(searchTypes)),
			types: Type.Optional(Type.Array(choice(searchTypes), { minItems: 1, maxItems: 5 })),
			market: Type.Optional(choice(["jp", "kr"] as const)),
		}),
		async query({ keyword, type, types, market }) {
			keyword = keyword.trim();
			if (!keyword || keyword.startsWith("-") || /[\r\n\0]/.test(keyword)) {
				throw new WestockReadError("arguments", "搜索关键词无效");
			}
			if (market && (type || types?.length)) {
				throw new WestockReadError("arguments", "日韩股 market 参数与 type/types 互斥，请仅传其一");
			}
			const args = ["search", keyword];
			if (market) {
				args.push("--market", market);
			} else {
				const merged = [...new Set([...(types ?? []), ...(type ? [type] : [])])];
				if (merged.length && !(merged.length === 1 && merged[0] === "stock")) {
					args.push("--type", merged.join(","));
				}
			}
			return evidence("当前代码搜索", await westock(args));
		},
	}),

	// 5. 全球宏观经济指标与海外预期日历（支持按日、按年、一键 region、36地区 expect）
	defineWestockTool({
		name: "tunmeng_macro",
		label: "WeStock 宏观指标与预期日历",
		description:
			"查询中国及美/港/日/欧宏观指标与 36 地区海外预期日历。" +
			"mode=list 列可用短名；mode=indicator 查主题指标（如 cn_core 一键7大核心指标、cn_term_spread、cn_lpr、cn_premium_value、us_inflation、us_monetary，年频指标传 year 或 start/end，日频/海外主题传 date）；" +
			"mode=expect 查海外预期日历（area 如 usa/chn/jpn + year）。",
		parameters: Type.Object({
			mode: Type.Optional(choice(["indicator", "list", "expect"] as const)),
			indicators: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 6 })),
			region: Type.Optional(choice(["cn", "us", "hk", "jp", "eu", "global"] as const)),
			area: Type.Optional(Type.String({ description: "3位 ISO3 地区码，如 usa、chn、jpn，用于 mode=expect" })),
			date: Type.Optional(dayParam),
			year: Type.Optional(Type.Integer({ minimum: 2000, maximum: 2030 })),
			start: Type.Optional(Type.String({ description: "起始年份 YYYY（如 2023）" })),
			end: Type.Optional(Type.String({ description: "结束年份 YYYY（如 2026）" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
		}),
		async query({ mode, indicators, region, area, date, year, start, end, limit }) {
			const effectiveMode = mode ?? (!indicators && !area ? "list" : area ? "expect" : "indicator");

			if (effectiveMode === "list") {
				const args = ["macro", "list", ...(region ? ["--region", region] : [])];
				return evidence(`宏观指标目录${region ? `（${region}）` : ""}`, await westock(args));
			}

			if (effectiveMode === "expect") {
				if (!area) return evidence("海外预期日历地区清单", await westock(["macro", "expect", "list"]));
				if (!/^[a-z]{3}$/i.test(area)) throw new WestockReadError("arguments", "area 须为 3 位 ISO3 地区码，如 usa、chn、jpn");
				const args = ["macro", "expect", "--area", area.toLowerCase()];
				if (start && end) args.push("--start", start, "--end", end);
				else args.push("--year", String(year ?? Number(today().slice(0, 4))));
				return evidence(`海外预期日历（${area.toUpperCase()}）`, await westock(args));
			}

			// mode === "indicator"
			const args = ["macro", "indicator"];
			if (indicators?.length) {
				if (indicators.some(id => !/^(?:cn|us|hk|jp|eu)_[a-z0-9_]{1,60}$/.test(id))) {
					throw new WestockReadError("arguments", "宏观指标短名格式无效，请先用 mode=list 查询");
				}
				args.push(indicators.join(","));
			} else if (region && region !== "global") {
				args.push("--region", region);
			} else {
				throw new WestockReadError("arguments", "请提供 indicators 短名列表，或指定 region（cn/us/hk/jp/eu）");
			}

			if (year !== undefined) {
				args.push("--year", String(year));
			} else if (start && end) {
				args.push("--start", start, "--end", end);
			} else {
				const day = checkedDay(date ?? today());
				args.push("--date", day);
			}
			if (limit !== undefined) args.push("--limit", String(limit));

			return evidence(
				"宏观经济指标｜以实际观测日及公开时点为准，未公布数据不作事实",
				await westock(args, 30_000),
			);
		},
	}),

	// 6. 新闻列表与正文
	defineWestockTool({
		name: "tunmeng_news",
		label: "WeStock 新闻列表与正文",
		description:
			"传 codes 查个股、指数（如 sh000001 大盘资讯）、板块、ETF、转债的近期新闻；或传 id 查单篇正文；" +
			"或传 hot=true 查全市场热门财经热文。through 可限制最晚发布日期。",
		parameters: Type.Object({
			codes: Type.Optional(codesParam(6)),
			id: Type.Optional(Type.String()),
			hot: Type.Optional(Type.Boolean()),
			through: Type.Optional(dayParam),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
		}),
		async query({ codes, id, hot, through, limit }) {
			if (through !== undefined) checkedDay(through);

			if (hot) {
				return evidence("全市场热门财经热文", await westock(["hot", "news"]));
			}
			if (id !== undefined) {
				if (codes || !/^(?:nes)?[a-z0-9]{8,64}$/i.test(id)) {
					throw new WestockReadError("arguments", "请提供新闻列表返回的单条 ID");
				}
				const raw = await westock(["news", "detail", id]);
				const published = raw.match(/^日期:\s*(\S+)\s*\|/m)?.[1];
				const date = published && Number.isFinite(Date.parse(published)) ? chinaDay.format(new Date(published)) : undefined;
				if (through && (!date || date > through)) {
					return evidence(`新闻 ${id}`, "数据不足：发布日期无法核实或晚于截止日。");
				}
				const plain = raw.replace(/<\/?p\b[^>]*>|<br\s*\/?>/gi, "\n").replace(/<!--[\s\S]*?-->|<[^>]+>/g, "");
				return evidence(`新闻 ${id}${date ? `｜北京时间发布日 ${date}` : ""}｜媒体报道`, plain, date);
			}
			if (!codes) throw new WestockReadError("arguments", "请提供新闻标的代码、新闻 ID 或 hot=true");
			const checked = checkedCodes(codes, 6);
			const fetchLimit = String(limit ?? (through ? 30 : 12));
			const raw = await westock(["news", "list", checked.join(","), "--limit", fetchLimit]);
			let includesDay = false;
			const sections = raw.split(/(?=^\*\*[a-z0-9._]+\*\*\s*$)/mi).flatMap(section => {
				const rows = parseTable(section)
					.filter(row => row.id && (!through || (isDate(row.time?.slice(0, 10)) && row.time.slice(0, 10) <= through)))
					.slice(0, limit ?? 12);
				includesDay ||= !!through && rows.some(row => row.time?.slice(0, 10) === through);
				const table = compactTable(rows, ["id", "src", "time", "title", "url"]);
				const title = section.match(/^\*\*[^\n]+\*\*/)?.[0];
				return table ? [[title, table].filter(Boolean).join("\n\n")] : [];
			});
			return evidence(
				`近期新闻样本${through ? `｜仅保留发布日不晚于 ${through} 的条目` : ""}`,
				sections.join("\n\n"),
				includesDay ? through : undefined,
				sections.length ? undefined : emptyRead("tunmeng_news"),
			);
		},
	}),

	// 7. 沪深场内 ETF 资料与净值（支持多代码批量）
	defineWestockTool({
		name: "tunmeng_etf",
		label: "WeStock ETF 资料与净值",
		description:
			"查询沪深场内 ETF（sh/sz）。profile 为档案与费率；overview 为规模/溢折率/回撤/净申购/估值百分位；" +
			"holdings 为申赎清单与重仓股涨跌；nav 为历史单位净值区间（非场内 K 线）。",
		parameters: Type.Object({
			code: Type.Optional(Type.String({ description: "单个沪深 ETF 代码（向下兼容）" })),
			codes: Type.Optional(codesParam(10, "（仅限沪深场内 ETF，如 sh510300）")),
			view: choice(["profile", "overview", "holdings", "nav"] as const),
			start: Type.Optional(dayParam),
			end: Type.Optional(dayParam),
		}),
		async query({ code, codes, view, start, end }) {
			const list = checkedCodes(codes ?? (code ? [code] : []), 10);
			if (list.some(c => !isHuShenCode(c))) {
				throw new WestockReadError("arguments", "ETF 基金维度工具仅支持沪深场内 ETF（sh/sz 前缀）");
			}
			if (view !== "nav") {
				if (start || end) throw new WestockReadError("arguments", "ETF 档案、运作与持仓仅支持最新数据，历史净值请用 nav");
				return evidence(
					`${list.join(",")}｜最新 ${view}｜不可回填为历史持仓或流向`,
					await westock(["etf", view, list.join(",")]),
				);
			}
			if (start === undefined || end === undefined || checkedDay(start) > checkedDay(end)) {
				throw new WestockReadError("arguments", "ETF 净值须提供有效起止日，起日不能晚于结束日");
			}
			const raw = await westock(["etf", "nav", list.join(","), "--start", start, "--end", end]);
			if (list.length > 1) {
				return evidence(`${list.join(",")}｜净值区间 ${start} 至 ${end}`, raw);
			}
			const rows = parseTable(raw);
			return evidence(
				`${list[0]}｜净值区间 ${start} 至 ${end}`,
				compactTable(
					rows.filter(row => isDate(row.date) && row.date >= start && row.date <= end),
					["date", "nav", "closePrice", "navChange", "navChangePct"],
				),
			);
		},
	}),

	// 8. [新增] 基本面、财报三大表、分红回购与披露日历
	defineWestockTool({
		name: "tunmeng_fundamentals",
		label: "WeStock 基本面、财报与分红回购",
		description:
			"查询公司基本面核心数据：profile（公司简况与所属行业）、finance（三大报表，默认核心窄表，单表请显式传 statement 以节省配额）、" +
			"dividend（历史与未实施分红，长投收息必查）、buyback（A/港股回购）、shareholder（A/港股十大股东与户数）、disclosure（来源当前提供的财报预约记录，按 reportEndDate 核对报告期）。" +
			"注意：A/港/美股财报币种与口径不同，对比分析勿跨市场混批；单季增速看 _Q 后缀，比率直读披露值不手算。",
		parameters: Type.Object({
			codes: codesParam(10),
			view: choice(["profile", "finance", "dividend", "buyback", "shareholder", "disclosure"] as const),
			statement: Type.Optional(choice(["income", "balance", "cashflow"] as const)),
			fields: Type.Optional(choice(["core", "all"] as const)),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
			years: Type.Optional(Type.Integer({ minimum: 1, maximum: 15 })),
			include_pending: Type.Optional(Type.Boolean({ description: "仅 dividend 有效：是否含未实施分红方案（--all）" })),
			start: Type.Optional(dayParam),
			end: Type.Optional(dayParam),
		}),
		async query({ codes, view, statement, fields, limit, years, include_pending, start, end }) {
			const list = checkedCodes(codes, view === "profile" || view === "disclosure" ? 20 : 10);
			if (view === "shareholder" && list.some(isUsCode)) {
				throw new WestockReadError("unsupported", "股东结构（shareholder）仅支持 A 股和港股，美股暂不支持。");
			}
			if (view === "buyback" && list.some(isUsCode)) {
				throw new WestockReadError("unsupported", "公司回购（buyback）仅支持 A 股和港股，美股暂不支持。");
			}

			const args: string[] = [view, list.join(",")];
			if (view === "finance") {
				if (statement) args.push("--type", statement);
				if (fields) args.push("--fields", fields);
				if (start && end) {
					if (checkedDay(start) > checkedDay(end)) throw new WestockReadError("arguments", "财报起日不能晚于止日");
					args.push("--start", start, "--end", end);
				} else if (limit !== undefined) {
					args.push("--limit", String(limit));
				}
			} else if (view === "dividend") {
				if (years !== undefined) args.push("--years", String(years));
				if (include_pending) args.push("--all");
			} else if (view === "buyback" && start && end) {
				if (checkedDay(start) > checkedDay(end)) throw new WestockReadError("arguments", "回购起日不能晚于止日");
				args.push("--start", start, "--end", end);
			}

			const raw = await westock(args, view === "finance" ? 35_000 : 25_000);
			const basis = view === "disclosure" ? "按报告期引用预约日期，实际披露以公告或财报确认" : "金额沿用上市地币种，同比区分累计与单季(_Q)";
			return evidence(`基本面/${view}｜${list.join(",")}｜${basis}`, raw);
		},
	}),

	// 9. [新增] 机构评级、一致预期、评分与券商研报
	defineWestockTool({
		name: "tunmeng_expectations",
		label: "WeStock 机构评级、一致预期与研报",
		description:
			"查询市场预期与机构观点：rating（目标价均值/高低、评级分布、近7月动量、股价vs目标价）、" +
			"consensus（A/港股一致预期营收/净利/EPS/PE/目标价）、score（综合/资金/基本面/风险/技术评分）、" +
			"esg（A股中证/聚源 ESG 评级）、report_list（个股或行业 pt* 研报列表）、report_detail（单篇研报全文）。" +
			"引用机构目标价时须标明机构口径与覆盖家数。",
		parameters: Type.Object({
			view: choice(["rating", "consensus", "score", "esg", "report_list", "report_detail"] as const),
			codes: Type.Optional(codesParam(10)),
			id: Type.Optional(Type.String({ description: "研报 ID（res/rek/reu 开头），仅 report_detail 使用" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
			esg_source: Type.Optional(choice(["csi", "jy"] as const)),
		}),
		async query({ view, codes, id, limit, esg_source }) {
			if (view === "report_detail") {
				if (!id || !/^(?:res|rek|reu)[a-z0-9]{6,32}$/i.test(id.trim())) {
					throw new WestockReadError("arguments", "请提供 report_list 返回的原始研报 ID（res/rek/reu 开头）");
				}
				return evidence(`券商研报正文｜${id}`, await westock(["report", "detail", id.trim()]));
			}
			if (!codes?.length) throw new WestockReadError("arguments", `${view} 必须提供 codes 参数`);
			const list = checkedCodes(codes, 10);

			if (view === "consensus" && list.some(isUsCode)) {
				throw new WestockReadError("unsupported", "一致预期（consensus）仅支持 A 股和港股；美股请改用 view=rating。");
			}
			if (view === "esg" && list.some(c => !isAShareCode(c))) {
				throw new WestockReadError("unsupported", "ESG 评级仅支持 A 股（sh/sz/bj）。");
			}

			const args =
				view === "report_list"
					? ["report", "list", list.join(","), "--limit", String(limit ?? 10)]
					: [view, list.join(","), ...(view === "esg" && esg_source ? ["--source", esg_source] : [])];

			const raw = await westock(args, 30_000);
			const label = `预期与研报/${view}｜${list.join(",")}｜外部机构观点仅供参考，须与基线口径隔离`;
			if (view === "consensus") {
				// A symbol without forecast coverage is represented by its own key/value table.
				const missing = new Set(raw.split(/\r?\n[ \t]*\r?\n/).flatMap(section => {
					const rows = parseTable(section);
					return rows.length === 1 && rows[0].key === "code" ? [rows[0].value?.toLowerCase()] : [];
				}));
				const gaps = list.filter(code => missing.has(code.toLowerCase()));
				if (gaps.length) {
					const message = `WeStock 未返回 ${gaps.join("、")} 的一致预期明细。机构评级按其自身口径引用。`;
					if (gaps.length === list.length) {
						return issueResult(readIssue("READ_EMPTY", "tunmeng_expectations", message, "keep_gap"));
					}
					return evidence(label, message + "\n\n" + raw);
				}
			}
			return evidence(label, raw);
		},
	}),

	// 10. [新增] 资金流向、筹码分布、两融、南北向、卖空与龙虎榜
	defineWestockTool({
		name: "tunmeng_capital",
		label: "WeStock 资金流向、筹码与两融",
		description:
			"查询二级市场资金与筹码结构：flow（A股/港股/A股板块主力资金，美股不支持）、chip（A股筹码获利盘与集中度）、" +
			"margin（沪深两融余额与趋势，T+1更新）、north_holding（A股个股/申万行业北向季度持仓）、" +
			"south_holding（港股南下持仓）、short（港股/美股卖空比率与回补天数）、" +
			"block（沪深大宗交易折溢价）、lhb（沪深个股龙虎榜明细）、market_lhb（全市场龙虎榜榜单）。",
		parameters: Type.Object({
			view: choice(["flow", "chip", "margin", "north_holding", "south_holding", "short", "block", "lhb", "market_lhb"] as const),
			codes: Type.Optional(codesParam(10)),
			date: Type.Optional(dayParam),
			start: Type.Optional(dayParam),
			end: Type.Optional(dayParam),
			lhb_type: Type.Optional(choice(["all", "institution", "activeseat"] as const)),
		}),
		async query({ view, codes, date, start, end, lhb_type }) {
			if (view === "market_lhb") {
				const day = date ? checkedDay(date) : undefined;
				const args = ["lhb", ...(lhb_type ? ["--type", lhb_type] : []), ...(day ? ["--date", day] : [])];
				return evidence(`全市场龙虎榜${day ? `｜${day}` : ""}`, await westock(args));
			}
			if (!codes?.length) throw new WestockReadError("arguments", `${view} 必须提供 codes 参数`);
			const list = checkedCodes(codes, 10);

			if (view === "flow" && list.some(isUsCode)) {
				throw new WestockReadError("unsupported", "美股不支持资金流向（flow），请改用 view=short 查询美股卖空数据。");
			}
			if (view === "chip" && list.some(c => !isAShareCode(c))) {
				throw new WestockReadError("unsupported", "筹码分布（chip）仅支持沪深京 A 股。");
			}
			if (["margin", "block", "lhb"].includes(view) && list.some(c => !isHuShenCode(c))) {
				throw new WestockReadError("unsupported", `${view} 仅支持沪深 A 股（sh/sz）。`);
			}
			if (view === "south_holding" && list.some(c => !isHkCode(c))) {
				throw new WestockReadError("unsupported", "南下资金持仓（south_holding）仅支持港股（hk）。");
			}
			if (view === "short" && list.some(c => !isHkCode(c) && !isUsCode(c))) {
				throw new WestockReadError("unsupported", "卖空数据（short）仅支持港股（hk）与美股（us）。");
			}
			if (view === "north_holding") {
				const hasStock = list.some(isAShareCode);
				const hasSector = list.some(isSectorCode);
				if ((hasStock && hasSector) || (!hasStock && !hasSector)) {
					throw new WestockReadError("unsupported", "北向持仓仅支持 A 股个股或申万行业板块（pt*），且不可混查。");
				}
			}

			const subCmdMap: Record<string, string[]> = {
				flow: ["fund", "flow"],
				chip: ["chip"],
				margin: ["fund", "margin"],
				north_holding: ["fund", "north-holding"],
				south_holding: ["fund", "south-holding"],
				short: ["fund", "short"],
				block: ["fund", "block"],
				lhb: ["fund", "lhb"],
			};
			const args = [...subCmdMap[view], list.join(",")];
			if (start && end) {
				if (checkedDay(start) > checkedDay(end)) throw new WestockReadError("arguments", "起日不能晚于止日");
				args.push("--start", start, "--end", end);
			} else if (date) {
				args.push("--date", checkedDay(date));
			}

			return evidence(
				`资金与筹码/${view}｜${list.join(",")}｜聚合净额直读，勿二次累加；注意 T+1 披露时效`,
				await westock(args, 30_000),
			);
		},
	}),

	// 11. [新增] 公告、8类风险排查、公司事件与投资/交易日历
	defineWestockTool({
		name: "tunmeng_events_risk",
		label: "WeStock 公告、风险排查与交易日历",
		description:
			"查询催化与排雷核心证据：notice_list/notice_detail（官方公告列表与全文）、risk（A股8类风险：ST/质押/解禁/诉讼/增发/高管变动/增减持/评级，单批上限4只）、" +
			"event（三市场公司事件明细：解禁/增减持/拆并股/停复牌/电话会等）、calendar（个股投资事件日历：财报/分红/解禁/新股/停复牌）、" +
			"trade_calendar（沪深京、港股、美股交易所开市/休市日历。按北京时间确认自然日，并注明交易所的交易日期）。",
		parameters: Type.Object({
			view: choice(["notice_list", "notice_detail", "risk", "event", "calendar", "trade_calendar"] as const),
			codes: Type.Optional(codesParam(10)),
			id: Type.Optional(Type.String({ description: "公告 ID（nos/nok/nou 开头），仅 notice_detail 使用" })),
			notice_type: Type.Optional(Type.Integer({ minimum: 0, maximum: 7, description: "0全部/1财务/2配股/3增发/4股权变动/5重大/6风险/7其他" })),
			risk_types: Type.Optional(Type.Array(choice(["specialtrade", "pledge", "unlock", "lawsuit", "seasonedissue", "leaderchange", "executivetransfer", "bondrating"] as const))),
			event_type: Type.Optional(Type.String({ description: "event 子类型（如 shares/institution/buyback/shareunlock/split/call/list），传 list 可查可用清单" })),
			calendar_events: Type.Optional(Type.Array(choice(["all", "financial_report", "dividend", "ipo", "suspension", "meeting", "share_unlock", "seo", "split", "call"] as const))),
			market: Type.Optional(choice(["hs", "hk", "us"] as const)),
			date: Type.Optional(dayParam),
			start: Type.Optional(dayParam),
			end: Type.Optional(dayParam),
			year: Type.Optional(Type.Integer({ minimum: 2020, maximum: 2030 })),
			trading_only: Type.Optional(Type.Boolean()),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
		}),
		async query(params) {
			const { view } = params;

			if (view === "trade_calendar") {
				const market = params.market ?? "hs";
				const args = ["trade-calendar", "--market", market];
				if (Number(Boolean(params.date)) + Number(Boolean(params.start || params.end)) + Number(Boolean(params.year)) > 1 ||
					Boolean(params.start) !== Boolean(params.end)) {
					throw new WestockReadError("arguments", "交易日历请指定单日、完整起止日或年份中的一种。");
				}
				if (params.date) args.push("--date", checkedDay(params.date, true));
				else if (params.start && params.end) {
					if (checkedDay(params.start, true) > checkedDay(params.end, true)) {
						throw new WestockReadError("arguments", "交易日历起日不能晚于止日");
					}
					args.push("--start", params.start, "--end", params.end);
				} else if (params.year) {
					args.push("--year", String(params.year));
				}
				if (params.trading_only) args.push("--trading-only");
				if (params.limit !== undefined) args.push("--limit", String(params.limit));
				return evidence(`交易所开市/休市日历｜${market}｜请求自然日按北京时间解释，交易日期沿用交易所口径`, await westock(args));
			}

			if (view === "calendar") {
				const args = ["calendar"];
				if (params.date) args.push("--date", checkedDay(params.date, true));
				if (params.calendar_events?.length) args.push("--event", params.calendar_events.join(","));
				if (params.market) args.push("--market", params.market);
				if (params.limit) args.push("--limit", String(params.limit));
				return evidence(`个股投资事件日历（${params.market ?? "hs"}）`, await westock(args));
			}

			if (view === "notice_detail") {
				if (!params.id || !/^(?:nos|nok|nou)[a-z0-9]{4,32}$/i.test(params.id.trim())) {
					throw new WestockReadError("arguments", "请提供 notice_list 返回的公告 ID（nos/nok/nou 开头）");
				}
				return evidence(`官方公告正文｜${params.id}`, await westock(["notice", "detail", params.id.trim()]));
			}

			if (view === "event" && params.event_type === "list") {
				return evidence("公司事件支持类型清单", await westock(["event", "--list"]));
			}

			if (!params.codes?.length) throw new WestockReadError("arguments", `${view} 必须提供 codes 参数`);

			if (view === "risk") {
				// risk 每只查 8 类接口，按 westockdata 规范限 4 只防限频
				const list = checkedCodes(params.codes, 4);
				if (list.some(c => !isAShareCode(c))) {
					throw new WestockReadError("unsupported", "风险事件（risk）仅支持 A 股个股（sh/sz/bj）。");
				}
				const args = ["risk", list.join(","), ...(params.risk_types?.length ? ["--types", params.risk_types.join(",")] : [])];
				return evidence(`A股8类风险排查｜${list.join(",")}`, await westock(args, 35_000));
			}

			if (view === "notice_list") {
				const list = checkedCodes(params.codes, 10);
				const args = [
					"notice", "list", list.join(","),
					...(params.notice_type !== undefined ? ["--type", String(params.notice_type)] : []),
					...(params.limit !== undefined ? ["--limit", String(params.limit)] : []),
				];
				return evidence(`官方公告列表｜${list.join(",")}`, await westock(args));
			}

			// view === "event"
			const list = checkedCodes(params.codes, 10);
			if (!params.event_type) throw new WestockReadError("arguments", "请提供 event_type（或传 'list' 查看可用类型）");
			return evidence(
				`公司事件明细/${params.event_type}｜${list.join(",")}`,
				await westock(["event", list.join(","), "--type", params.event_type]),
			);
		},
	}),

	// 12. [新增] 板块行情榜、估值百分位、申万盈利预测/财务、行业经营与产业链图谱
	defineWestockTool({
		name: "tunmeng_sector_chain",
		label: "WeStock 板块估值、行业经营与产业链",
		description:
			"查询行业/板块与产业链证据：ranking（板块涨幅/资金流/区间涨跌幅榜）、info（板块画像）、constituent（板块成份股）、" +
			"valuation（板块 PE/PB/PS/股息率及历史百分位）、forecast（申万一二级行业未来3年一致预期）、" +
			"finance（申万行业 TTM 财务聚合）、oper（29个行业高频经营数据如价格/产量/库存，传中文行业名而非 pt 代码）、" +
			"chain_stock（个股所属产业链节点与关联度）、chain_graph（产业链上中下游图谱）、chain_list（产业链主题清单）。",
		parameters: Type.Object({
			view: choice(["ranking", "info", "constituent", "valuation", "forecast", "finance", "oper", "chain_stock", "chain_graph", "chain_list"] as const),
			codes: Type.Optional(codesParam(10, "（板块查 pt* 代码，chain_stock 查单只个股代码）")),
			industry: Type.Optional(Type.String({ description: "oper 用的中文行业名或短码（如 '煤炭'、'coal'，传 'list' 列清单）；或 chain_graph 用的产业链主题名" })),
			chain_category: Type.Optional(choice(["upstream", "midstream", "downstream"] as const)),
			kind: Type.Optional(choice(["industry", "concept", "sw1", "sw2", "sw3", "style", "area"] as const)),
			rank_type: Type.Optional(choice(["changePct", "turnover", "mainInflow", "mainOutflow", "mainNetInflow", "mainNetInflow5d", "mainNetInflow20d", "chg5d", "chg20d", "chg60d", "chg120d", "chg250d"] as const)),
			order: Type.Optional(choice(["desc", "asc"] as const)),
			date: Type.Optional(dayParam),
			start: Type.Optional(dayParam),
			end: Type.Optional(dayParam),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
		}),
		async query(params) {
			const { view } = params;

			if (view === "ranking") {
				const args = [
					"sector", "ranking",
					...(params.kind ? ["--kind", params.kind] : []),
					...(params.rank_type ? ["--type", params.rank_type] : []),
					...(params.order ? ["--order", params.order] : []),
					...(params.date ? ["--date", checkedDay(params.date)] : []),
					...(params.limit ? ["--limit", String(params.limit)] : []),
				];
				return evidence("板块行情与资金流排行（金额原样万元）", await westock(args));
			}

			if (view === "oper") {
				if (!params.industry || params.industry === "list") {
					return evidence("支持经营数据的行业清单", await westock(["sector", "oper", "--list"]));
				}
				if (isSectorCode(params.industry)) {
					throw new WestockReadError("arguments", "行业经营数据（oper）须传中文行业名或英文短码（如 煤炭 / coal），不能传 pt* 板块代码");
				}
				const args = ["sector", "oper", params.industry.trim(), ...(params.date ? ["--date", checkedDay(params.date)] : [])];
				return evidence(`行业高频经营数据｜${params.industry}`, await westock(args));
			}

			if (view === "chain_list") {
				return evidence("产业链主题清单", await westock(["industry-chain", "list"]));
			}

			if (view === "chain_graph") {
				if (!params.industry?.trim()) throw new WestockReadError("arguments", "chain_graph 须通过 industry 参数提供产业链主题名（如 白酒、集成电路）");
				const args = ["industry-chain", "graph", params.industry.trim(), ...(params.chain_category ? ["--category", params.chain_category] : [])];
				return evidence(`产业链图谱｜${params.industry}`, await westock(args));
			}

			if (view === "chain_stock") {
				if (!params.codes?.length) throw new WestockReadError("arguments", "chain_stock 须提供单只股票代码");
				const [code] = checkedCodes(params.codes, 1);
				return evidence(`个股所属产业链｜${code}`, await westock(["industry-chain", "stock", code]));
			}

			// info / constituent / valuation / forecast / finance -> 均需 pt* 板块代码
			if (!params.codes?.length) throw new WestockReadError("arguments", `sector ${view} 须提供 pt* 板块代码（先用 tunmeng_market_search type=sector 获取）`);
			const list = checkedCodes(params.codes, 10);
			if (list.some(c => !isSectorCode(c))) {
				throw new WestockReadError("arguments", `sector ${view} 仅接受 pt* 板块代码；查个股所属行业请用 tunmeng_fundamentals(view='profile')`);
			}
			const args = ["sector", view, list.join(",")];
			if ((view === "valuation" || view === "finance") && params.start && params.end) {
				if (list.length > 1) throw new WestockReadError("arguments", `sector ${view} 历史区间查询每次仅支持单个板块`);
				if (checkedDay(params.start) > checkedDay(params.end)) throw new WestockReadError("arguments", "起日不能晚于止日");
				args.push("--start", params.start, "--end", params.end);
			} else if (params.date && ["valuation", "forecast", "finance"].includes(view)) {
				args.push("--date", checkedDay(params.date));
			}

			return evidence(`板块与行业/${view}｜${list.join(",")}`, await westock(args, 30_000));
		},
	}),
] as const;

export type WestockToolName = typeof WESTOCK_TOOLS[number]["name"];
