import { Type, type Static } from "typebox";
import { isDate } from "../core/config.ts";
import { escapeText, formatField } from "./reply/format.ts";
import { assertsRangePosition, judgmentIssue, peComparison, rangeDistance } from "./reply/judgment.ts";
import { incompatibleValue, subjectiveRating, unsupportedCoverage, wrongTradeoff } from "./reply/meaning.ts";
export { renderVerified } from "./reply/render.ts";
import type { PublishedBaseline } from "./evidence.ts";
import { normalizeCode } from "./market/tools.ts";
import { calculateGroundedExpression, reviewReplyNumbers } from "./numbers.ts";
import { venue, type Plan } from "./routes.ts";

const shortText = Type.String({ minLength: 1, maxLength: 240 });
export const reference = Type.Object({
	row: Type.String({ description: "工具表格引用列，例 E2.3。" }),
	field: Type.String({ description: "工具表格中的原字段名。" }),
	code: Type.Optional(Type.String({ description: "主张对应的证券代码。可以省略，程序会显示来源行自己的代码。" })),
	date: Type.Optional(Type.String({ description: "该字段的日期，格式 YYYY-MM-DD。可以省略。" })),
	currency: Type.Optional(Type.String({ description: "该字段的币种。可以省略。" })),
}, { additionalProperties: false });
export const structuredReplySchema = Type.Object({
	timeline: Type.Optional(Type.Boolean({ description: "仅当本轮工具提供已核验时间线时，传 true 采用其标题和走势，不必重写。可补充风险或下一步。" })),
	stance: Type.Optional(Type.Union([Type.Literal("偏积极"), Type.Literal("偏中性"), Type.Literal("偏谨慎")])),
	facts: Type.Optional(Type.Array(reference, { maxItems: 10 })),
	analysis: Type.Optional(Type.Array(Type.Object({
		section: Type.Union([Type.Literal("结论"), Type.Literal("理由"), Type.Literal("估值"), Type.Literal("走势"),
			Type.Literal("情景"), Type.Literal("关注条件"), Type.Literal("风险"), Type.Literal("下一步"), Type.Literal("代价")]),
		text: Type.String({ minLength: 1, maxLength: 360,
			description: "纯文字。用 {{1}} 引用本条 evidence 第一项的值（含单位），{{指标2}} 引用第二项中文指标名和值，{{计算1}} 引用已复算结果。禁止手写数字。" }),
		evidence: Type.Array(reference, { minItems: 1, maxItems: 4 }),
	}, { additionalProperties: false }), { maxItems: 10 })),
	gaps: Type.Optional(Type.Array(shortText, { maxItems: 4 })),
}, { additionalProperties: false });
export type Reply = Static<typeof structuredReplySchema>;
type Ref = Static<typeof reference>;
type Source = {
	tool: string; view?: string; text: string; codes: string[]; market?: string; period?: string;
	publication?: Omit<PublishedBaseline, "shareableSummary">;
};
export type EvidenceRow = {
	id: string; source: Source; cells: Record<string, string>; code?: string; date?: string; time?: string;
	currency?: string; holding?: string;
};
type Row = EvidenceRow;
export type Fact = {
	key: string; label: string; text: string; field: string; inline: string; metric: string;
	code?: string; name?: string; subject?: string; currency?: string; time?: string; source: string;
	baseline?: boolean; citation?: string; context?: string;
};
type IssueCode = "invalid_reply" | "row_unknown" | "field_missing" | "scope_mismatch" | "date_mismatch" | "movement_basis" |
	"metric_mismatch" | "tradeoff_mismatch" | "probability_basis" |
	"currency_mismatch" | "text_unverified" | "inline_reference" | "comparison_basis" | "unsupported_cause" |
	"empty_reply" | "need_plan" | "clarification" | "stale_event" | "period_basis" | "threshold_basis" |
	"valuation_basis" | "price_basis" | "profit_basis";
export type ReplyIssue = { field: string; code: IssueCode };
export type VerifiedReply = {
	stance?: Reply["stance"]; facts: Fact[];
	analysis: { section: string; text: string; facts: Fact[]; displayed: string[]; order: number }[];
	gaps: string[]; issues: ReplyIssue[]; clarify?: string;
};

function securityCode(value?: string) {
	try { return value && normalizeCode(value.trim()) || undefined; } catch { return undefined; }
}

function dateFrom(value?: string) {
	const raw = value?.trim();
	const compact = raw?.match(/^(\d{4})(\d{2})(\d{2})(?:\d{4}(?:\d{2})?)?$/);
	const day = compact ? compact.slice(1).join("-") : raw?.slice(0, 10);
	return day && isDate(day) ? day : undefined;
}

const splitCells = (line: string) => line.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim());
const tableLine = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const divider = (line: string) => /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line);
const headerCode = /^\s*(?:#{1,6}\s+)?`?([a-z][a-z0-9_.-]{2,23})`?\s*(?:｜|：|:|$)/i;
const present = (value?: string) => value && !/^(?:-|—|N\/A|null)$/i.test(value) ? value : undefined;

function marketCurrency(code?: string) {
	if (/^(?:sh|sz|bj)\d/.test(code ?? "")) return "CNY";
	if (/^hk/i.test(code ?? "")) return "HKD";
	if (/^us/i.test(code ?? "")) return "USD";
}

// Number rows only in the model's copy. Stored evidence retains the original tool output.
export function indexedEvidence(source: Source, id: string) {
	const rows: Row[] = [];
	const lines = source.text.split(/\r?\n/);
	let columns: string[] | undefined;
	let sectionCode: string | undefined;
	const display = lines.map((line, index) => {
		if (!tableLine(line)) {
			columns = undefined;
			const heading = securityCode(line.replace(/^\*\*(.+)\*\*$/, "$1").match(headerCode)?.[1]);
			if (heading && source.codes.includes(heading)) sectionCode = heading;
			else if (/^\s*#{1,6}\s+/.test(line) || /^(?:各标的|来源：)/.test(line)) sectionCode = undefined;
			return line;
		}
		if (divider(line)) return columns ? line.replace("|", "| --- |") : line;
		if (!columns && divider(lines[index + 1] ?? "")) {
			columns = splitCells(line);
			return line.replace("|", "| 引用 |");
		}
		if (!columns) return line;
		const values = splitCells(line);
		if (columns.length !== values.length) return line;
		const cells = Object.fromEntries(columns.map((key, i) => [key, values[i]]));
		const explicitCode = cells.code || cells.symbol || cells.ts_code || cells.stockCode || cells["证券代码"];
		const row = id + "." + (rows.length + 1);
		const singleFundHolding = source.tool === "tunmeng_etf" && source.view === "holdings" &&
			source.codes.length === 1 && explicitCode && cells.ratio;
		const code = singleFundHolding ? source.codes[0] : explicitCode
			? securityCode(explicitCode) : sectionCode ?? (source.codes.length === 1 ? source.codes[0] : undefined);
		const time = cells.time || cells.trade_time || cells.date || cells.tradeDate || cells.trade_date ||
			cells.publishDate || cells.publish_date || cells.ann_date || cells.annDate || cells.reportEndDate || cells.EndDate || cells.reportDate;
		rows.push({
			id: row, source, cells, time, date: dateFrom(time),
			code, holding: singleFundHolding ? [cells.name, explicitCode].filter(Boolean).join(" ") : undefined,
			currency: present(cells.price_currency) || present(cells.currency) || present(cells["币种"]) ||
				(source.tool === "tunmeng_fundamentals" && source.view === "finance" && /^(sh|sz|bj)\d{6}$/.test(code ?? "") ? "CNY" : undefined) ||
				(["tunmeng_market_quotes", "tunmeng_market_history", "tunmeng_capital", "tunmeng_movement_compare"].includes(source.tool) ? marketCurrency(code) : undefined),
		});
		return line.replace("|", "| " + row + " |");
	});
	return { rows, text: display.join("\n") };
}

const officialTools = new Set(["tunmeng_movement_compare", "tunmeng_market_quotes", "tunmeng_market_history", "tunmeng_fundamentals", "tunmeng_events_risk",
	"tunmeng_news", "tunmeng_etf", "tunmeng_capital", "tunmeng_expectations", "tunmeng_sector_chain", "tunmeng_market", "tunmeng_macro", "tunmeng_research_read"]);
const metadataFields = new Set(["id", "url", "src", "symbol", "code", "time", "name", "date", "price_currency", "currency"]);
const sourceNames: Record<string, string> = {
	tunmeng_movement_compare: "分时对照",
	tunmeng_market_quotes: "行情", tunmeng_market_history: "K 线与技术指标", tunmeng_fundamentals: "公司资料", tunmeng_events_risk: "事件资料",
	tunmeng_news: "资讯", tunmeng_etf: "ETF 资料", tunmeng_capital: "资金数据", tunmeng_expectations: "机构预期",
	tunmeng_sector_chain: "行业资料", tunmeng_market: "大盘", tunmeng_macro: "宏观数据", tunmeng_research_read: "已发布基线",
};

const safeCell = (value: string) => value.length <= 200 && !/@|https?:\/\/|[\u0000-\u001f\u007f]/.test(value);

export function lookup(ref: Ref, rows: Map<string, Row>, plan: Plan, asOf: string, dateOnly = false): Fact | IssueCode {
	const row = rows.get(ref.row.trim());
	if (!row || !officialTools.has(row.source.tool)) return "row_unknown";
	const field = ref.field.trim();
	const value = row.cells[field];
	if (!Object.hasOwn(row.cells, field) || !value || /^(?:-|—|N\/A|null|暂无|无数据)$/i.test(value) ||
		!safeCell(value) || metadataFields.has(field) && !(dateOnly && row.date && row.time === value && /^(time|date)$/.test(field))) return "field_missing";
	const baseline = row.source.tool === "tunmeng_research_read";
	const publication = baseline ? row.source.publication : undefined;
	if (baseline && (plan.time === "historical_quote" || plan.time === "frozen")) return "date_mismatch";
	if (baseline && (plan.kind !== "decision" || !row.code || !plan.codes.includes(row.code) ||
		!row.source.codes.includes(row.code))) return "scope_mismatch";
	if (publication && publication.code !== row.code) return "scope_mismatch";
	if (publication && publication.evidenceThrough !== row.date) return "date_mismatch";
	const symbols = [...plan.codes, ...(plan.benchmarks ?? [])];
	const broad = row.source.view === "trade_calendar" || row.source.tool === "tunmeng_market" || row.source.tool === "tunmeng_macro";
	if (ref.code !== undefined && (!row.code || securityCode(ref.code) !== row.code) ||
		!broad && symbols.length && (!row.code || !symbols.includes(row.code))) return "scope_mismatch";
	if (ref.date !== undefined && ref.date !== row.date ||
		plan.time === "historical_quote" && (!row.date || row.date !== plan.date) ||
		plan.time === "current" && row.date && row.date > asOf && row.source.view !== "trade_calendar" &&
			row.source.view !== "calendar" && row.source.view !== "disclosure") return "date_mismatch";
	if (ref.currency !== undefined && ref.currency.trim().toUpperCase() !== row.currency?.toUpperCase()) return "currency_mismatch";
	const { label, units, inline, metric } = formatField(row, field);
	const name = present(row.cells.name);
	const subject = row.holding ? [row.code, "持仓", row.holding].join(" ") :
		row.code ? [name === row.code ? undefined : name, row.code].filter(Boolean).join(" ") : row.source.market?.toUpperCase();
	if ([subject, field, row.currency, row.time].some(item => item && !safeCell(item))) return "field_missing";
	const time = row.time?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
	const shownTime = time ? `${time[1]}-${time[2]}-${time[3]} ${time[4]}:${time[5]}:${time[6]}` : row.time;
	const context = !baseline ? [] : field === "合理价值区间" || field === "成立条件" ? [row.cells["情景"]] :
		field === "触发条件" ? [row.cells["类型"], row.cells["窗口"]] : [];
	if (context.some(item => item && !safeCell(item)) || publication && !safeCell(publication.version)) return "field_missing";
	const caption = [subject, ...context, label].filter(Boolean).map(item => escapeText(item!)).join(" · ");
	const citation = publication && `${publication.code} · ${escapeText(publication.version)} · 发布于 ${publication.publishedOn} · 证据截至 ${publication.evidenceThrough}`;
	const provenance = [sourceNames[row.source.tool], shownTime].filter(Boolean).map(item => escapeText(item!)).join("，");
	const text = `${caption} ${escapeText(value + units)}` + (citation ? "" : `（${provenance}）`);
	return {
		key: row.id + "." + field, label, text, field, inline, metric, code: row.code, currency: row.currency,
		subject: subject && escapeText(subject), name: name && escapeText(name), source: sourceNames[row.source.tool],
		time: shownTime && escapeText(shownTime),
		...(baseline ? { baseline, citation, context: escapeText(context.filter(Boolean).join(" · ")) } : {}),
	};
}

export function usableProse(text: string) {
	const plain = text.trim();
	return plain && !/[\d０-９%％？?<>@{}\u0000-\u001f\u007f]|https?:|保证|稳赚|已(?:替你|为你|帮你)?(?:下单|盯盘|发预警)|无风险/.test(plain) &&
		reviewReplyNumbers(plain, "").valid ? escapeText(plain) : undefined;
}

type Calculations = { items: readonly { equation: string; value: string }[]; user: string; inlineRange?: boolean };
const placeholder = /\{\{(指标|日期|时刻|名称|计算)?([1-9]\d?)\}\}/g;

// Some providers translate the slot name or prefix an index with a field. Bind only exact matches.
function normalizeSlots(text: string, refs: Ref[]) {
	const aliases = new Map([["metric", "指标"], ["indicator", "指标"], ["date", "日期"], ["calc", "计算"], ["value", ""]]);
	return text.replace(/\{\{([^{}]+)\}\}/g, (token, name: string) => {
		const alias = /^(metric|indicator|date|calc|value)([1-9]\d?)$/.exec(name);
		if (alias) return "{{" + aliases.get(alias[1]) + alias[2] + "}}";
		const i = refs.findIndex((ref, index) => name === ref.field + (index + 1));
		if (i < 0) return token;
		const label = /^(?:ma\.)?MA_|^MainNetFlow/.test(refs[i].field) ? "指标" : "";
		return "{{" + label + (i + 1) + "}}";
	});
}

// A period in a field label is factual only if that exact period occurs in this paragraph's references.
function proseWithoutPeriods(text: string, facts: Fact[]) {
	return text.replace(/(?<![\d.])(\d+)\s*(?:个交易日|日均线|日|周高点|周低点)/g, (raw, n: string, offset: number) => {
		const matched = facts.some(f => {
			if (raw.endsWith("均线")) return f.label === n + " 日均线";
			if (raw.endsWith("周高点")) return f.label === n + " 周最高价";
			if (raw.endsWith("周低点")) return f.label === n + " 周最低价";
			if (f.field === "MainNetFlow" + n + "D" && /^\s*主力/.test(text.slice(offset + raw.length))) return true;
			return /(?:近|过去|最近)\s*$/.test(text.slice(0, offset)) && (f.field === "chg_" + n + "d" || f.field === "MainNetFlow" + n + "D");
		});
		return matched ? "指标周期" : raw;
	});
}

// Look up slots only within this statement. No template evaluation, no substitutions in source data.
function fillSlots(text: string, facts: Fact[], calculations?: Calculations) {
	const displayed = new Set<string>();
	let valid = true;
	const rendered = escapeText(text).replace(placeholder, (_, kind: string | undefined, index: string, offset: number, source: string) => {
		const i = Number(index) - 1;
		const fact = facts[i];
		const prefix = source.slice(0, offset).trimEnd();
		const value = (amount: string) => {
			const negative = /(?:净流出|下跌|跌了|(?<!涨)跌幅?|下降|下滑|回落|低了|回撤|跑输|亏损)(?:了|约|近|达|了约)?$/.test(prefix);
			return `**${negative && amount.startsWith("-") ? amount.slice(1) : amount}**`;
		};
		if (kind === "计算") {
			const item = calculations?.items[i];
			// A result for another security must not be borrowed just because it exists in the same turn.
			const inputs = [calculations?.user, ...facts.map(f => f.text)].join("\n");
			if (item && /^-?\d+(?:\.\d+)?%?$/.test(item.value) && calculateGroundedExpression(item.equation, inputs) !== undefined)
				return value(item.value);
		} else if (fact) {
			if (kind === "名称") {
				if (!fact.name) valid = false;
				return fact.name ?? "";
			}
			if (kind === "时刻") {
				const clock = fact.time?.match(/^\d{4}-\d\d-\d\d[ T]([01]\d:[0-5]\d|2[0-3]:[0-5]\d)(:[0-5]\d)?$/);
				if (!clock) { valid = false; return ""; }
				if (fact.field === "time" || fact.field === "date") displayed.add(fact.key);
				return clock[1] + (clock[2] ?? "");
			}
			if (kind === "日期" && fact.time) {
				if (fact.field === "time" || fact.field === "date") displayed.add(fact.key);
				return fact.time;
			}
			if (kind !== "日期") {
				if (fact.field === "time" || fact.field === "date") {
					if (!kind && fact.time) { displayed.add(fact.key); return fact.time; }
					valid = false;
				}
				displayed.add(fact.key);
				if (/^MainNetFlow(?:\d+D)?$/.test(fact.field) && !/净流[出入](?:约|达)?$/.test(prefix)) {
					const description = /主力(?:资金)?$/.test(prefix) ? fact.metric.replace(/^.*?(?=净流[入出])/, "") :
						/(?:近|过去)[一二三四五六七八九十百\d ]+(?:个交易日|日)$/.test(prefix) ? fact.metric.replace(/^近 \d+ 日/, "") : fact.metric;
					return value(description);
				}
				const redundant = prefix.endsWith(fact.label) || fact.field === "触发条件" ||
					fact.field === "PeTTM" && /市盈率(?:仅|只有|约为|为|是|约)?$/.test(prefix) ||
					/^NPParentCompany(?:Cut)?YOY(?:_Q)?$/.test(fact.field) && /净利(?:润)?同比(?:增幅|增长|高增|下滑|下降)?$/.test(prefix) ||
					/^chg_/.test(fact.field) && /(?:近|过去)[一二三四五六七八九十百\d ]+(?:个交易日|日)$/.test(prefix);
				const needsLabel = /^(?:ma\.)?MA_\d+$/.test(fact.field) && !/均线(?:为|在|约)?$/.test(prefix);
				return value((kind === "指标" || needsLabel) && !redundant ? fact.metric : fact.inline);
			}
		}
		valid = false;
		return "";
	}).replace(/(港元|美元|日元|韩元|元|倍)\*\*\s*\1/g, "$1**");
	return valid ? { text: rendered, displayed: [...displayed] } : undefined;
}

function checkComparison(text: string, slots: string, facts: Fact[], plan: Plan, inlineRange?: boolean): IssueCode | undefined {
	const ranges = facts.filter(f => f.baseline && f.field === "合理价值区间");
	const prices = facts.filter(f => f.source === "行情" && f.field === "price");
	const displays = (f: Fact) => {
		const index = facts.indexOf(f) + 1;
		return slots.includes("{{" + index + "}}") || slots.includes("{{指标" + index + "}}");
	};
	if (plan.kind === "decision" && plan.time === "current" && assertsRangePosition(text) &&
		(!ranges.length || !prices.length || inlineRange && (!ranges.some(displays) || !prices.some(displays))))
		return "comparison_basis";
	if (!ranges.length) return;
	if (!prices.length && /现价|报价|当前(?:价格|股价)|股价|低于|高于|跌破|落在/.test(text)) return "comparison_basis";
	for (const price of prices) {
		for (const range of ranges) {
			if (!price.code || range.code !== price.code) return "scope_mismatch";
			if (!price.currency || price.currency.toUpperCase() !== range.currency?.toUpperCase()) return "currency_mismatch";
			if (!price.time) return "date_mismatch";
		}
	}
}

function dailyBar(row: Row) {
	return row.source.tool === "tunmeng_market_history" && row.source.view === "kline" &&
		(row.source.period ?? "day") === "day";
}

const minuteBar = (row: Row) => row.source.tool === "tunmeng_movement_compare" && row.source.period === "m1";
const eventRow = (row: Row) => row.source.tool === "tunmeng_news" ||
	row.source.tool === "tunmeng_events_risk" && row.source.view === "notice_list";

function preceded(event: Row, move: Row, start?: string) {
	if (!event.date || !move.date) return false;
	if (event.date !== move.date) return Boolean(start && event.date >= start && event.date < move.date);
	const clock = (row: Row) => row.time?.replace(/[-: T]/g, "").match(/^\d{8}([01]\d[0-5]\d|2[0-3][0-5]\d)([0-5]\d)?$/);
	const published = clock(event), observed = clock(move);
	if (!published || !observed) return false;
	// When seconds are missing we cannot order two events in the same minute.
	return published[1] < observed[1] || Boolean(published[1] === observed[1] && published[2] &&
		observed[2] && published[2] < observed[2]);
}

// Require a comparable benchmark or a dated clue. Neither establishes causality.
function movementBasis(refs: Ref[], rows: Map<string, Row>, plan: Plan, asOf: string) {
	const sources = refs.map(ref => ({ row: rows.get(ref.row.trim())!, field: ref.field.trim() }));
	const all = [...rows.values()];
	const end = plan.window?.end ?? asOf;
	return sources.some(({ row: move, field }) => {
		const code = move.code, day = move.date;
		if (!code || !plan.codes.includes(code) || !day || day > end || (plan.window && day < plan.window.start) ||
			(plan.movement === "today" && day !== end)) return false;
		const interval = plan.movement === "recent" && (plan.window ? /^chg_(5|10|20|60)d$/.test(field) : field === "chg_5d");
		if (minuteBar(move) ? field !== "minute_pct" : move.source.tool === "tunmeng_market_quotes" ? field !== "change_percent" && !interval :
			!dailyBar(move) || field !== "change_pct") return false;
		const market = venue(code);
		if (all.some(row => row.source.view === "trade_calendar" && row.source.market === market &&
			row.date === day && /^(否|false|0|休市)$/i.test(row.cells.isTrading))) return false;
		const days = [...new Set(all.flatMap(row => row.code === code && dailyBar(row) && row.date && row.date <= end ? [row.date] : []))].sort();
		if (!plan.window && days.some(date => date > day) && (interval || !days.slice(-5).includes(day))) return false;
		const prior = days.filter(date => date < day);
		const start = plan.window?.start ?? (interval ? prior.slice(-5)[0] : prior.at(-1));
		// Check *every* cited comparator/event, so a valid peer cannot mask a late headline.
		const context = sources.filter(({ row }) => row.code !== code || eventRow(row));
		return context.length > 0 && context.every(({ row, field: other }) => {
			if (row.code === code) {
				const turn = all.find(r => r.code === code && minuteBar(r) && r.date === day && r.cells.phase?.includes("首次分钟末"));
				return preceded(row, move, start) && (!turn || preceded(row, turn, start));
			}
			return Boolean(row.code && plan.benchmarks?.includes(row.code) && market !== "other" &&
				venue(row.code) === market && row.date === day && other === field &&
				(minuteBar(move) ? minuteBar(row) && sources.some(s => s.row.code === code && minuteBar(s.row) &&
					s.row.time === row.time && s.field === field) :
					move.source.tool === "tunmeng_market_quotes" ? row.source.tool === move.source.tool : dailyBar(row)));
		});
	});
}

function movementIssue(section: string, prose: string, refs: Ref[], rows: Map<string, Row>, plan: Plan, date: string): IssueCode | undefined {
	const cited = refs.map(r => rows.get(r.row.trim())!);
	const minutes = cited.filter(minuteBar);
	const end = plan.movement ? plan.window?.end ?? date : date;
	const own = minutes.filter(r => r.code && plan.codes.includes(r.code));
	if (minutes.some(r => r.date !== end) || minutes.length && !own.length) return "movement_basis";
	if (plan.movement && (/^(估值|代价|情景)$/.test(section) ||
		/估值区间|合理价值|仓位|建仓|加仓|减仓|买入|卖出|止损|抄底|接刀|选错|等待的代价|收盘快照/.test(prose))) return "movement_basis";
	const denial = /无法|不能|不足以|不确定|尚无|没有证据|难以|未能|未证实|缺少|未核实|不能认定/;
	const assertions = prose.split(/[。；！]/).filter(s => !denial.test(s)).join("。");
	if (/主因|主要原因|得益于|因为|导致|引发|推动|带动|拉[了回]|刺激|归因于|造成|催化了|所致/.test(assertions)) return "unsupported_cause";
	if (/(?<![昨前])收[盘涨跌]|报收/.test(assertions)) return "movement_basis";
	if (/早盘|上午|午后|下午|尾盘|翻红|翻绿|先跌后涨|先涨后跌|冲高回落|探底回升|低开高走|高开低走|盘中.*(?:涨|跌|拉升|反弹|回落)/.test(assertions) &&
		!own.length && (plan.movement ?? plan.compare) === "today") return "movement_basis";
	const crossing = /(?:首次.*|同时|同步)翻([红绿])/.exec(assertions);
	if (crossing) {
		const tag = "首次分钟末翻" + crossing[1];
		const valid = own.some(r => r.cells.phase?.includes(tag) && (!/同[时步]翻/.test(assertions) ||
			minutes.some(p => p.code !== r.code && p.time === r.time && p.cells.phase?.includes(tag))));
		if (!valid) return "movement_basis";
	}
	if (own.length && cited.some(r => r.source.tool === "tunmeng_capital") && /买盘|资金.*(?:拉|回流|涌入|推动|进场)/.test(assertions))
		return "unsupported_cause";
	const events = cited.filter(eventRow);
	if (/报道|研报|新闻|公告/.test(prose) && /发布|披露|报道[在于称]|已经|提到|提及|谈到/.test(prose) &&
		!events.some(e => refs.some(ref => ref.row.trim() === e.id && ref.field.trim() === "title"))) return "movement_basis";
	if (/主力.*净流[入出]/.test(prose) && !refs.some(r => /^MainNetFlow/.test(r.field)) &&
		!events.some(e => e.cells.title?.includes("主力净流"))) return "movement_basis";
	if (section === "风险" && events.length && denial.test(prose)) {
		// A later article may be cited to rule it out, never to explain an earlier turn.
		if (/此前|在后|之后|晚于|才发布|已经|此前已/.test(prose) &&
			!events.every(e => own.some(m => e.code === m.code && preceded(m, e)))) return "movement_basis";
		return;
	}
	const comparison = cited.some(r => r.code && plan.benchmarks?.includes(r.code)) ||
		/板块|大盘|指数|同行|同步|同时翻|跑赢|跑输/.test(assertions);
	if (comparison || events.length || ["关注条件", "理由"].includes(section)) {
		if (!movementBasis(refs, rows, plan, date)) return "movement_basis";
	}
}

export function verifyReply(input: Reply, rows: Map<string, Row>, plan: Plan, date: string, calculations?: Calculations): VerifiedReply {
	const issues: ReplyIssue[] = [];
	const fact = (ref: Ref, field: string, dateOnly = false) => {
		const value = lookup(ref, rows, plan, date, dateOnly);
		if (typeof value !== "string") return value;
		issues.push({ field, code: value });
	};
	const facts = (input.facts ?? []).flatMap((ref, i) => fact(ref, `facts[${i}]`) ?? []);
	const analysis = (input.analysis ?? []).flatMap((part, i) => {
		const text = normalizeSlots(part.text, part.evidence)
			.replace(/[（(]见(?:附随|所附|附带|下方)报道[）)]/g, "")
			.replace(/单季(?:归母)?净利(?:润)?同比(?:增幅|增长)?\s*(?=\{\{指标([1-9]\d?)\}\})/g, (raw, i) =>
				part.evidence[Number(i) - 1]?.field === "NPParentCompanyYOY_Q" ? "" : raw)
			.replace(/(?:年内|年初至今)\s*(?=\{\{指标([1-9]\d?)\}\})/g, (raw, i) =>
				part.evidence[Number(i) - 1]?.field === "chg_ytd" ? "" : raw)
			.replace(/单季(?:营收|营业收入|归母净利(?:润)?)?\s*(?=\{\{指标([1-9]\d?)\}\})/g, (raw, i) =>
				part.evidence[Number(i) - 1]?.field.endsWith("_Q") ? "" : raw)
			.replace(/(?:归母净利(?:润)?|营业总?收入|单季)\s*(?=\{\{指标([1-9]\d?)\}\})/g, (raw, i) => {
				const field = part.evidence[Number(i) - 1]?.field ?? "";
				const matched = raw.startsWith("单季") ? field.endsWith("_Q") : raw.startsWith("归母") ?
					/^NPParentCompanyYOY/.test(field) : /^(OperatingRevenueGrowRate|TORGrowRate)/.test(field);
				return matched ? "" : raw;
			})
			.replace(/(?:的)?([上下][沿限])\s*(\{\{(?:指标)?([1-9]\d?)\}\})/g, (raw, side, slot, i) =>
				part.evidence[Number(i) - 1]?.field === "合理价值区间" ? slot + "的" + side : raw);
		const evidence = part.evidence.map((ref, j) =>
			fact(ref, `analysis[${i}].evidence[${j}]`, text.includes(`{{日期${j + 1}}}`) || text.includes(`{{时刻${j + 1}}}`) ||
				Boolean(plan.movement && text.includes(`{{${j + 1}}}`))));
		const prose = proseWithoutPeriods(text.replace(placeholder, "引用"), evidence.filter(f => f !== undefined));
		if (!usableProse(prose)) {
			issues.push({ field: `analysis[${i}].text`, code: /[{}]/.test(prose) ? "inline_reference" : "text_unverified" });
			return [];
		}
		if (!evidence.length || !evidence.every(item => item !== undefined)) return [];
		const mismatch = [...text.matchAll(placeholder)].find(m => {
			const ref = evidence[Number(m[2]) - 1];
			return ref && (!m[1] || m[1] === "指标") && incompatibleValue(text.slice(0, m.index), ref, text.slice(m.index! + m[0].length));
		});
		const attribution = plan.kind === "decision" && prose.split(/[。；！？]/).some(s =>
			/炒作.{0,4}泡沫|挤.{0,5}泡沫|获利(?:盘|资金)?.{0,5}(?:兑现|回吐|了结)|兑现浮盈|(?:洗盘|出货|砸盘|资金出逃|题材退潮)(?:导致|造成|引发)|(?:下跌|回调|涨跌).{0,8}(?:主因|因为|源于|所致)/.test(s) &&
			!/可能|猜测|推测|不能确认|还不能|无法确认|尚未证实|不能证明|不足以|未核实/.test(s));
		const problem = mismatch ? "metric_mismatch" :
			attribution ? "unsupported_cause" :
			subjectiveRating(prose, calculations?.user) ? "probability_basis" :
			unsupportedCoverage(prose) ? "unsupported_cause" :
			part.section === "代价" && wrongTradeoff(prose, calculations?.user ?? "") ? "tradeoff_mismatch" :
			/(?:概率|胜率|把握|几率|可能性).{0,10}(?:引用|百分之|[一二三四五六七八九十]成)|(?:引用|[一二三四五六七八九十]成|百分之[一二三四五六七八九十]+).{0,6}(?:概率|胜率|把握|几率|可能性)/.test(prose) ? "probability_basis" : undefined;
		if (problem) {
			issues.push({ field: "analysis[" + i + "].text" + (mismatch ? "." + mismatch[0] : ""), code: problem });
			return [];
		}
		const distance = plan.time === "current" && part.section === "理由" ? rangeDistance(text, evidence) : undefined;
		const comparison = checkComparison(prose, text, evidence, plan, calculations?.inlineRange) ??
			(distance?.invalid ? "comparison_basis" : undefined) ??
			judgmentIssue(text, evidence, part.evidence.map(ref => rows.get(ref.row.trim())!), plan, date);
		if (comparison) {
			issues.push({ field: `analysis[${i}].evidence`, code: comparison });
			return [];
		}
		if (evidence.some(f => /^(?:chg_|change_pct|change_percent)/.test(f.field)) &&
			prose.split(/[。；！]/).some(sentence => /主因是|主因在于|主要是由于|主要对应|完全是因为|直接导致/.test(sentence)
				&& !/可能|或许|尚无|无法|不能/.test(sentence))) {
			issues.push({ field: `analysis[${i}].text`, code: "unsupported_cause" });
			return [];
		}
		const filled = fillSlots(text, evidence, calculations);
		if (filled && distance?.fact && distance.note) {
			const range = "**" + distance.fact.inline + "**";
			const start = filled.text.indexOf(range);
			if (start >= 0) {
				const end = start + range.length;
				const after = end + (/^的?[上下][沿限]/.exec(filled.text.slice(end))?.[0].length ?? 0);
				filled.text = filled.text.slice(0, after) + distance.note + filled.text.slice(after);
			}
		}
		if (!filled) {
			issues.push({ field: `analysis[${i}].text`, code: "inline_reference" });
			return [];
		}
		if (plan.time === "current" && plan.kind === "decision" && evidence.some(f => f.field === "pe_ratio" && filled.displayed.includes(f.key)) &&
			evidence.some(f => f.field === "PeTTM" && filled.displayed.includes(f.key))) filled.text = peComparison(filled.text, evidence);
		const move = (plan.movement || part.evidence.some(r => minuteBar(rows.get(r.row.trim())!))) &&
			movementIssue(part.section, prose, part.evidence, rows, plan, date);
		if (move) {
			issues.push({ field: `analysis[${i}].evidence`, code: move });
			return [];
		}
		return [{ section: part.section, ...filled, facts: evidence, order: i }];
	});
	const gaps = (input.gaps ?? []).flatMap((gap, i) => {
		if (subjectiveRating(gap, calculations?.user) || unsupportedCoverage(gap)) {
			issues.push({ field: "gaps[" + i + "]", code: "text_unverified" });
			return [];
		}
		const text = usableProse(gap);
		if (!text) issues.push({ field: `gaps[${i}]`, code: "text_unverified" });
		return text ?? [];
	});
	if (!facts.length && !analysis.length) issues.push({ field: "facts", code: "empty_reply" });
	return { facts, analysis, gaps, issues, stance: input.stance };
}

export function mergeVerified(previous: VerifiedReply | undefined, next: VerifiedReply): VerifiedReply {
	if (!previous) return next;
	// A local repair resubmits only rejected items, in their original order.
	const rejected = [...new Set(previous.issues.flatMap(issue => {
		const match = /^analysis\[(\d+)\]/.exec(issue.field);
		return match ? [Number(match[1])] : [];
	}))];
	const local = rejected.length > 0 && next.analysis.length === rejected.length;
	const repairs = local ? next.analysis.map((part, index) => ({ ...part, order: rejected[index] })) : next.analysis;
	// Some models resubmit the entire answer. Replace repeated claims but retain other verified
	// reasons, even when those share a section with the repaired claim.
	const analysis = previous.analysis.filter(part => !next.analysis.some(repair =>
		part.section === repair.section && (part.text === repair.text || part.section === "结论" || part.section === "代价" ||
			!local && part.facts.length === repair.facts.length && part.facts.every(f => repair.facts.some(other => other.key === f.key)))));
	return {
		stance: next.stance ?? previous.stance,
		facts: [...previous.facts, ...next.facts],
		analysis: [...analysis, ...repairs].sort((a, b) => a.order - b.order),
		gaps: [...new Set([...previous.gaps, ...next.gaps])],
		issues: next.issues,
		clarify: next.clarify ?? previous.clarify,
	};
}

export function fallbackFacts(rows: Map<string, Row>, plan: Plan, date: string) {
	const sorted = [...rows.values()].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
	const facts: Fact[] = [];
	const seen = new Set<string>();
	const preferred = plan.movement ? ["isTrading", plan.movement === "recent" ? "chg_5d" : "change_percent", "price", "change_pct", "title"] :
		["price", "isTrading", "change_percent", "nav", "pe_ratio", "chg_20d", "title"];
	for (const field of preferred) {
		for (const row of sorted) {
			if (row.code && plan.codes.length && !plan.codes.includes(row.code)) continue;
			const key = [row.code || row.source.market || row.source.tool, field].join(":");
			if (seen.has(key)) continue;
			const value = lookup({ row: row.id, field }, rows, plan, date);
			if (typeof value === "string") continue;
			seen.add(key);
			facts.push(value);
			if (facts.length >= 5) return facts;
		}
	}
	return facts;
}
