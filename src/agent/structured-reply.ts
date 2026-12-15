import { Type, type Static } from "typebox";
import { isDate } from "../core/config.ts";
import { compliance } from "./delivery.ts";
import { normalizeCode } from "./market/tools.ts";
import { reviewReplyNumbers } from "./numbers.ts";
import type { Plan } from "./routes.ts";

const shortText = Type.String({ minLength: 1, maxLength: 240 });
const reference = Type.Object({
	row: Type.String({ description: "工具表格引用列，例 E2.3。" }),
	field: Type.String({ description: "工具表格中的原字段名。" }),
	code: Type.Optional(Type.String({ description: "主张对应的证券代码。可以省略，程序会显示来源行自己的代码。" })),
	date: Type.Optional(Type.String({ description: "该字段的日期，格式 YYYY-MM-DD。可以省略。" })),
	currency: Type.Optional(Type.String({ description: "该字段的币种。可以省略。" })),
}, { additionalProperties: false });
export const structuredReplySchema = Type.Object({
	facts: Type.Optional(Type.Array(reference, { maxItems: 10 })),
	analysis: Type.Optional(Type.Array(Type.Object({
		section: Type.Union([Type.Literal("结论"), Type.Literal("关注条件"), Type.Literal("风险"), Type.Literal("下一步")]),
		text: shortText,
		evidence: Type.Array(reference, { minItems: 1, maxItems: 4 }),
	}, { additionalProperties: false }), { maxItems: 5 })),
	gaps: Type.Optional(Type.Array(shortText, { maxItems: 4 })),
}, { additionalProperties: false });
type Reply = Static<typeof structuredReplySchema>;
type Ref = Static<typeof reference>;
type Source = { tool: string; view?: string; text: string; codes: string[]; market?: string };
export type EvidenceRow = {
	id: string; source: Source; cells: Record<string, string>; code?: string; date?: string; time?: string;
	currency?: string; holding?: string;
};
type Row = EvidenceRow;
type Fact = { key: string; label: string; text: string };
type IssueCode = "invalid_reply" | "row_unknown" | "field_missing" | "scope_mismatch" | "date_mismatch" |
	"currency_mismatch" | "text_unverified" | "empty_reply" | "need_plan" | "clarification";
export type ReplyIssue = { field: string; code: IssueCode };
export type VerifiedReply = { facts: Fact[]; analysis: { section: string; text: string; facts: Fact[] }[]; gaps: string[]; issues: ReplyIssue[]; clarify?: string };

function securityCode(value?: string) {
	try { return value && normalizeCode(value.trim()) || undefined; } catch { return undefined; }
}

function dateFrom(value?: string) {
	const raw = value?.trim();
	const compact = raw?.match(/^(\d{4})(\d{2})(\d{2})(?:\d{6})?$/);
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
			const heading = securityCode(line.match(headerCode)?.[1]);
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
			cells.publishDate || cells.publish_date || cells.ann_date || cells.annDate || cells.reportEndDate || cells.reportDate;
		rows.push({
			id: row, source, cells, time, date: dateFrom(time),
			code, holding: singleFundHolding ? [cells.name, explicitCode].filter(Boolean).join(" ") : undefined,
			currency: present(cells.price_currency) || present(cells.currency) || present(cells["币种"]) ||
				(source.tool === "tunmeng_market_quotes" ? marketCurrency(code) : undefined),
		});
		return line.replace("|", "| " + row + " |");
	});
	return { rows, text: display.join("\n") };
}

const fields: Record<string, string> = {
	price: "报价快照", prev_close: "昨收", close: "K 线收盘值", closePrice: "收盘序列值", change_percent: "涨跌幅",
	chg_20d: "近 20 日涨跌幅", chg_60d: "近 60 日涨跌幅", pe_ratio: "市盈率", pb_ratio: "市净率", dividend_ratio_ttm: "历史股息率（TTM）",
	isTrading: "是否开市", title: "标题", nav: "单位净值", date: "数据日期", name: "名称",
	reportEndDate: "报告期", last: "K 线末值", navChangePct: "净值变动幅度",
	managementFee: "管理费率", custodyFee: "托管费率", subscriptionFee: "认购费率", trackIndexName: "跟踪指数",
	disclosureDate: "披露日期", appointmentDate: "预约披露日", change_pct: "K 线涨跌幅",
};
const officialTools = new Set(["tunmeng_market_quotes", "tunmeng_market_history", "tunmeng_fundamentals", "tunmeng_events_risk",
	"tunmeng_news", "tunmeng_etf", "tunmeng_capital", "tunmeng_expectations", "tunmeng_sector_chain", "tunmeng_market", "tunmeng_macro"]);
const metadataFields = new Set(["id", "url", "src", "symbol", "code", "time", "name", "date", "price_currency", "currency"]);
const moneyFields = new Set(["price", "prev_close", "open", "high", "low", "last", "close", "closePrice"]);
const percentages = new Set(["change_percent", "chg_5d", "chg_10d", "chg_20d", "chg_60d", "chg_ytd", "dividend_ratio_ttm",
	"change_pct", "managementFee", "custodyFee", "subscriptionFee"]);
const escapeText = (value: string) => value.replace(/[\\`*_<>\[\]|]/g, "\\$&").replace(/[\r\n]+/g, " ").trim();
const sourceNames: Record<string, string> = {
	tunmeng_market_quotes: "行情", tunmeng_market_history: "K 线与技术指标", tunmeng_fundamentals: "公司资料", tunmeng_events_risk: "事件资料",
	tunmeng_news: "资讯", tunmeng_etf: "ETF 资料", tunmeng_capital: "资金数据", tunmeng_expectations: "机构预期",
	tunmeng_sector_chain: "行业资料", tunmeng_market: "大盘", tunmeng_macro: "宏观数据",
};

function lookup(ref: Ref, rows: Map<string, Row>, plan: Plan, asOf: string): Fact | IssueCode {
	const row = rows.get(ref.row.trim());
	if (!row || !officialTools.has(row.source.tool)) return "row_unknown";
	const field = ref.field.trim();
	const value = row.cells[field];
	if (!Object.hasOwn(row.cells, field) || !value || /^(?:-|—|N\/A|null|暂无|无数据)$/i.test(value) ||
		/@|https?:\/\/|[\u0000-\u001f\u007f]/.test(value) || value.length > 200 || metadataFields.has(field)) return "field_missing";
	const symbols = [...plan.codes, ...(plan.benchmarks ?? [])];
	const broad = row.source.view === "trade_calendar" || row.source.tool === "tunmeng_market" || row.source.tool === "tunmeng_macro";
	if (ref.code !== undefined && (!row.code || securityCode(ref.code) !== row.code) ||
		!broad && symbols.length && (!row.code || !symbols.includes(row.code))) return "scope_mismatch";
	if (ref.date !== undefined && ref.date !== row.date ||
		plan.time === "historical_quote" && (!row.date || row.date !== plan.date) ||
		plan.time === "current" && row.date && row.date > asOf && row.source.view !== "trade_calendar" &&
			row.source.view !== "calendar" && row.source.view !== "disclosure") return "date_mismatch";
	if (ref.currency !== undefined && ref.currency.trim().toUpperCase() !== row.currency?.toUpperCase()) return "currency_mismatch";
	const label = row.holding && field === "ratio" ? "持仓权重" : fields[field] ?? field;
	const name = row.cells.name;
	const subject = row.holding ? [row.code, "持仓", row.holding].join(" ") :
		row.code ? [name === row.code ? undefined : name, row.code].filter(Boolean).join(" ") : row.source.market?.toUpperCase();
	const time = row.time?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
	const shownTime = time ? `${time[1]}-${time[2]}-${time[3]} ${time[4]}:${time[5]}:${time[6]}` : row.time;
	const units = moneyFields.has(field) && row.currency ? " " + row.currency :
		(percentages.has(field) || row.holding && field === "ratio") && /^[-+]?\d+(?:\.\d+)?$/.test(value) ? "%" : "";
	const provenance = [sourceNames[row.source.tool], shownTime].filter(Boolean).map(item => escapeText(item!)).join("，");
	return { key: row.id + "." + field, label, text: `${subject ? escapeText(subject) + " · " : ""}${escapeText(label)} ${escapeText(value + units)}（${provenance}）` };
}

function usableProse(text: string) {
	const plain = text.trim();
	// Quantitative claims go through references. Prose is reserved for qualified interpretation and gaps.
	return plain && !/[\d%％？?<>@\u0000-\u001f\u007f]|https?:|保证|稳赚|已(?:替你|为你|帮你)?(?:下单|盯盘|发预警)|无风险/.test(plain) &&
		reviewReplyNumbers(plain, "").valid ? escapeText(plain) : undefined;
}

export function verifyReply(input: Reply, rows: Map<string, Row>, plan: Plan, date: string): VerifiedReply {
	const issues: ReplyIssue[] = [];
	const fact = (ref: Ref, field: string) => {
		const value = lookup(ref, rows, plan, date);
		if (typeof value !== "string") return value;
		issues.push({ field, code: value });
	};
	const facts = (input.facts ?? []).flatMap((ref, i) => fact(ref, `facts[${i}]`) ?? []);
	const analysis = (input.analysis ?? []).flatMap((part, i) => {
		const text = usableProse(part.text);
		const evidence = part.evidence.map((ref, j) => fact(ref, `analysis[${i}].evidence[${j}]`));
		if (!text) issues.push({ field: `analysis[${i}].text`, code: "text_unverified" });
		return text && evidence.length && evidence.every(item => item !== undefined)
			? [{ section: part.section, text, facts: evidence }] : [];
	});
	const gaps = (input.gaps ?? []).flatMap((gap, i) => {
		const text = usableProse(gap);
		if (!text) issues.push({ field: `gaps[${i}]`, code: "text_unverified" });
		return text ?? [];
	});
	if (!facts.length && !analysis.length) issues.push({ field: "facts", code: "empty_reply" });
	return { facts, analysis, gaps, issues };
}

export function mergeVerified(previous: VerifiedReply | undefined, next: VerifiedReply): VerifiedReply {
	if (!previous) return next;
	const sections = new Set(next.analysis.map(section => section.section));
	return {
		facts: [...previous.facts, ...next.facts],
		analysis: [...previous.analysis.filter(part => !sections.has(part.section)), ...next.analysis],
		gaps: [...new Set([...previous.gaps, ...next.gaps])],
		issues: next.issues,
		clarify: next.clarify ?? previous.clarify,
	};
}

export function fallbackFacts(rows: Map<string, Row>, plan: Plan, date: string) {
	const sorted = [...rows.values()].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
	const facts: Fact[] = [];
	const seen = new Set<string>();
	for (const field of ["price", "isTrading", "change_percent", "nav", "pe_ratio", "chg_20d", "title"]) {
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

export function renderVerified(reply: VerifiedReply, plan: Plan, partial: boolean, autoFacts: Fact[] = [], missing: string[] = []) {
	const all = [...new Map([...reply.facts, ...reply.analysis.flatMap(part => part.facts), ...autoFacts].map(fact => [fact.key, fact])).values()].slice(0, 12);
	const labels = new Map(all.map((fact, i) => [fact.key, i + 1]));
	const sections = ["结论", "关注条件", "风险", "下一步"].flatMap(section => {
		const parts = reply.analysis.filter(part => part.section === section && part.facts.every(fact => labels.has(fact.key)));
		return parts.length ? [`**${section}（分析判断）**\n` + parts.map(part =>
			`- ${part.text}（依据 ${[...new Set(part.facts.map(fact => labels.get(fact.key)))].join("、")}）`).join("\n")] : [];
	});
	const gaps = [...new Set([...reply.gaps, ...missing])];
	if (partial) gaps.unshift(plan.kind === "decision" && !sections.length
		? (all.length ? "现有资料不足以形成完整判断。" : "目前缺少可核实资料，无法形成完整判断。")
		: "部分内容未通过证据核验，已省略。");
	return [
		plan.time === "hindsight" ? "**含后见信息**" : "",
		...sections,
		all.length ? "**已核实资料 · WeStock**\n" + all.map((fact, i) => `${i + 1}. ${fact.text}`).join("\n") : "",
		gaps.length ? "**仍需确认**\n" + gaps.map(gap => "- " + gap).join("\n") : "",
		reply.clarify,
		plan.kind === "decision" ? compliance : "",
	].filter(Boolean).join("\n\n");
}
