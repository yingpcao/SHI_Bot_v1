import type { createMarketReader } from "./market/reader.ts";
import { parseTable } from "./market/table.ts";
import { isAShareStock, minuteInput, normalizeCode } from "./market/tools.ts";
import { readPlanEvidence, venue, type Plan } from "./routes.ts";
import type { EvidenceRow } from "./structured-reply.ts";

export const comparisonTool = minuteInput.name;
type Reader = ReturnType<typeof createMarketReader>;
// Verify proposed sector/index codes with the same public search, without an extra model round-trip.
export async function confirmBenchmarks(codes: string[], market: Reader, signal?: AbortSignal) {
	return Promise.all(codes.map(async code => {
		const type = /(?:^|_)pt/.test(code) ? "sector" : /^(?:sz399|sh000)/.test(code) ? "index" : undefined;
		if (!type) return false;
		const res = await market.read("tunmeng_market_search", { keyword: code, types: [type] }, signal);
		return !res.isError && res.content.some(item => item.type === "text" &&
			parseTable(item.text).some(row => row.code === code && !!row.name));
	}));
}
type Bar = { at: string; low: number; high: number; last: number };
type Series = Map<string, Bar>;
const positive = (s?: string) => s && /^\d+(?:\.\d+)?$/.test(s) && Number(s) > 0 && Number.isFinite(Number(s)) ? Number(s) : undefined;

// Exchange clock for the mainland m1 feed, which labels the afternoon's first bar 13:01.
function ordinal(at: string) {
	const minute = Number(at.slice(0, 2)) * 60 + Number(at.slice(3));
	if (minute >= 570 && minute <= 690) return minute - 570;
	if (minute > 780 && minute <= 900) return minute - 660;
	return -1;
}

export function parseMinutes(raw: string, codes: string[], day: string, cutoff: string) {
	const result = new Map<string, Series>();
	const conflicts = new Set<string>();
	for (const row of parseTable(raw)) {
		const stamp = /^(\d{4}-\d\d-\d\d)[ T](\d\d:[0-5]\d)(?::00)?$/.exec(row.date);
		if (!stamp || stamp[1] !== day || stamp[2] > cutoff || ordinal(stamp[2]) < 0) continue;
		const at = stamp[2];
		let code: string;
		try { code = normalizeCode(row.code || row.symbol || (codes.length === 1 ? codes[0] : "")); } catch { continue; }
		if (!codes.includes(code) || conflicts.has(code + at)) continue;
		const low = positive(row.low), high = positive(row.high), last = positive(row.last);
		if (!low || !high || !last || low > last || last > high) continue;
		const series = result.get(code) ?? new Map<string, Bar>();
		const old = series.get(at);
		if (old && (low !== old.low || high !== old.high || last !== old.last)) {
			series.delete(at);
			conflicts.add(code + at);
		} else series.set(at, { at, low, high, last });
		result.set(code, series);
	}
	return result;
}

function markers(series: Series, prev: number) {
	const bars = [...series.values()].sort((a, b) => a.at.localeCompare(b.at));
	const marks = new Map<string, string[]>();
	const mark = (bar: Bar, tag: string) => marks.set(bar.at, [...marks.get(bar.at) ?? [], tag]);
	const last = bars.at(-1)!;
	const continuous = ordinal(last.at) === bars.length - 1;
	const low = bars.reduce((a, b) => a.low <= b.low ? a : b);
	const high = bars.reduce((a, b) => a.high >= b.high ? a : b);
	mark(bars[0], "首条");
	mark(low, "样本低点");
	mark(high, "样本高点");
	// Only claim the first crossing when every minute from the open through that bar exists.
	const initial = bars.find(b => b.last !== prev);
	const cross = initial && bars.find(b => (initial.last - prev) * (b.last - prev) < 0);
	if (cross && bars.indexOf(cross) === ordinal(cross.at)) mark(cross, cross.last > prev ? "首次分钟末翻红" : "首次分钟末翻绿");
	mark(last, "末条");
	return { marks, continuous, cross: cross && marks.get(cross.at)?.some(m => m.startsWith("首次")) ? cross : undefined };
}

function compactName(value?: string) {
	return value && /^[\p{L}\d ·&（）()\-*]{1,32}$/u.test(value) ? value : "-";
}

export function minuteComparison(plan: Plan, day: string, rows: EvidenceRow[], data: Map<string, Series>) {
	const issues: string[] = [];
	const table: string[] = [];
	const turns = new Map<string, string>();
	const instruments = new Map<string, { series: Series; prev: number; name: string; points: ReturnType<typeof markers> }>();
	const benchmarks = plan.benchmarks ?? [];
	for (const code of [...plan.codes, ...benchmarks].filter(code => venue(code) === "hs")) {
		const quote = rows.find(r => r.source.tool === "tunmeng_market_quotes" && r.code === code && r.date === day);
		const series = data.get(code);
		const prev = positive(quote?.cells.prev_close);
		if (!series?.size || !prev) {
			issues.push(code + (series?.size ? " 缺少同日昨收，不能计算分时涨跌。" : " 未取得当日有效分钟线。"));
			continue;
		}
		const points = markers(series, prev);
		if (!points.continuous) issues.push(code + " 分钟线有缺口，只能说明所见时点。");
		instruments.set(code, { series, prev, name: compactName(quote?.cells.name), points });
	}
	// Preserve each instrument's own row. Never borrow a nearby minute, another code's close or m1 change_pct.
	const selected = new Map<string, Set<string>>();
	for (const code of plan.codes) {
		const target = instruments.get(code);
		if (!target) continue;
		const times = new Set(target.points.marks.keys());
		selected.set(code, times);
		if (target.points.cross) turns.set(code, target.points.cross.at);
		let paired = false;
		for (const peer of benchmarks) {
			const other = instruments.get(peer);
			if (!other) continue;
			// An index feed may lag the equity feed by several bars. Keep the
			// latest actual common minute, even when neither side turned there.
			if (plan.movement === "today") {
				const common = [...target.series.keys()].filter(t => other.series.has(t)).sort().at(-1);
				if (common) times.add(common);
			}
			const matched = [...times].filter(t => other.series.has(t));
			if (matched.length < times.size) issues.push(code + " 与 " + peer + " 部分时点无法对齐。");
			if (!matched.length) continue;
			paired = true;
			selected.set(peer, new Set([...selected.get(peer) ?? [], ...matched]));
		}
		if (!paired) issues.push(code + " 无同分钟基准，只能描述该标的。");
	}
	for (const at of [...new Set([...selected.values()].flatMap(times => [...times]))].sort()) {
		for (const [code, times] of selected) {
			if (!times.has(at)) continue;
			const { series, prev, name, points } = instruments.get(code)!;
			const bar = series.get(at)!;
			const pct = (bar.last / prev - 1) * 100;
			const mark = points.marks.get(at)?.join("、") || "同期";
			table.push("| " + [code, name, day + " " + at, mark, bar.last, Number(pct.toFixed(6)), bar.low, bar.high, prev].join(" | ") + " |");
		}
	}
	const text = table.length ? [
		"| code | name | time | phase | last | minute_pct | low | high | prev_close |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |", ...table,
	].join("\n") : "";
	return { text, turns, issues };
}

export function recentBars(plan: Plan, rows: EvidenceRow[], end: string) {
	return rows.filter(r => r.code && r.date && r.date <= end && (!plan.window || r.date >= plan.window.start) &&
		r.source.tool === "tunmeng_market_history" && r.source.view === "kline" && r.source.period === "day" &&
		r.source.codes.includes(r.code) && /^[+-]?\d+(\.\d+)?%?$/.test(r.cells.change_pct)).sort((a, b) => a.date!.localeCompare(b.date!));
}

function recentPairs(plan: Plan, rows: EvidenceRow[], end: string) {
	const bars = recentBars(plan, rows, end);
	return plan.codes.map(code => {
		const own = bars.filter(r => r.code === code).slice(plan.window ? 0 : -5);
		if (!own.length) return code + " 缺少区间日线。";
		const pivot = own.reduce((a, b) => Math.abs(parseFloat(a.cells.change_pct)) >= Math.abs(parseFloat(b.cells.change_pct)) ? a : b);
		const paired = (plan.benchmarks ?? []).filter(peer => venue(peer) === venue(code)).flatMap(peer => {
			const r = bars.find(r => r.code === peer && r.date === pivot.date);
			return r ? [peer + " " + r.id] : [];
		});
		return code + " 已取到 " + own.length + " 个交易日，样本单日涨跌幅绝对值最大在 " + pivot.date +
			"（" + pivot.id + "），" + (paired.length ? "同日 change_pct 对照 " + paired.join("、") : "无同日可比基准") + "。";
	});
}

// A search hit can be an industry directory with no intraday feed. A business acronym in
// the issuer's profile can identify an additional concept benchmark, never membership.
async function supplementBenchmarks(plan: Plan, market: Reader, rows: Map<string, EvidenceRow>, day: string, signal?: AbortSignal) {
	const targets = plan.codes.filter(isAShareStock);
	const peers = plan.benchmarks ?? [];
	if (targets.length !== 1 || peers.length >= 4) return;
	const search = async (keyword: string, type: "sector" | "index", industry = false) => {
		const result = await market.read("tunmeng_market_search", { keyword, types: [type] }, signal);
		if (result.isError) return;
		const matches = result.content.flatMap(item => item.type === "text" ? parseTable(item.text) : [])
			.filter(row => row.name === keyword && (type === "sector" ? /^pt/i : /^(sz399|sh000)/i).test(row.code) &&
				(!industry || /^申万[一二三]级行业/.test(row.sectorCategory)));
		if (matches.length !== 1) return;
		try { return normalizeCode(matches[0].code); } catch { return; }
	};
	const concept = async () => {
		const sectors = peers.filter(code => /(?:^|_)pt/.test(code));
		const industry = market.evidence.filter(item => item.tool === "tunmeng_market_search" && item.usable)
			.flatMap(item => parseTable(item.text)).filter(row => sectors.includes(row.code) && /申万三级/.test(row.sectorCategory));
		if (sectors.length && !industry.length) return;
		const profile = await market.read("tunmeng_fundamentals", { codes: targets, view: "profile" }, signal);
		if (profile.isError) return;
		const business = profile.content.flatMap(item => item.type === "text" ? parseTable(item.text) : [])
			.find(row => row.code === targets[0])?.business;
		const match = business?.match(/(?:主营|从事|专注于|主要产品)[^。；]{0,28}?([\u4e00-\u9fff]{2,12})[（(]([A-Z][A-Z0-9-]{1,8})s?[）)]/);
		if (!match || industry.length && !industry.some(r => match[1].includes(r.name))) return;
		return search(match[2] + "概念", "sector");
	};
	const industry = async () => {
		await market.read("tunmeng_fundamentals", { codes: targets, view: "profile" }, signal);
		const profile = [...rows.values()].find(r => r.source.view === "profile" && r.source.codes.includes(targets[0]) &&
			r.code === targets[0] && (!r.date || r.date <= day));
		const name = profile?.cells.industry;
		if (name && /^[\p{L}\d&·（）() -]{2,38}$/u.test(name)) return search(name, "sector", true);
	};
	const [sector, index] = await Promise.all([plan.expandMovement ? industry() : plan.quickMovement ? undefined : concept(), peers.some(p => /^(sz399|sh000)/.test(p)) ? undefined :
		search(targets[0].startsWith("sz") ? "深证成指" : "沪深300", "index")]);
	const additions = [sector, index].filter((code): code is string => !!code && !plan.codes.includes(code) && !peers.includes(code));
	plan.benchmarks = [...peers, ...additions].slice(0, 4);
	return additions.slice(0, 4 - peers.length);
}

// Both tunmeng_plan and a direct SDK call use this same per-turn operation and the reader's cache.
export async function compareMovement(plan: Plan, today: string, cutoff: string, market: Reader,
	rows: Map<string, EvidenceRow>, index: (text: string, codes: string[]) => string, signal?: AbortSignal) {
	const day = plan.movement ? plan.window?.end ?? today : today;
	const horizon = plan.movement ?? plan.compare ?? "today";
	const history = plan.expandMovement ? market.read("tunmeng_market_history",
		{ codes: plan.codes, view: "kline", period: "day", limit: 3, end: day }, signal) : undefined;
	const extra = horizon === "today" && day === today ? await supplementBenchmarks(plan, market, rows, day, signal) : undefined;
	const codes = [...plan.codes, ...(plan.benchmarks ?? [])].filter(code => venue(code) === "hs");
	const batches: string[][] = [];
	if (horizon === "today" && plan.codes.some(code => venue(code) === "hs")) {
		for (let i = 0; i < codes.length; i += 6) batches.push(codes.slice(i, i + 6));
	}
	const data = new Map<string, Series>();
	const read = async (group: string[]) => {
		const response = await market.read(comparisonTool, { codes: group, date: day }, signal);
		if (response.isError || response.details?.readIssue) return;
		const raw = response.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
		for (const [code, series] of parseMinutes(raw, group, day, day === today ? cutoff : "15:00")) data.set(code, series);
	};
	const [evidence] = await Promise.all([readPlanEvidence(plan, today, market, signal), history, ...batches.map(read)]);
	const current = [...rows.values()];
	const notes = ["【" + comparisonTool + "】" + (horizon === "today" ? "当日" : "区间") + "对照，截止日 " + day];
	if (extra?.length) notes.push("补充核定的对照 " + extra.join("、") + "。" +
		(plan.quickMovement ? "" : "概念板块按主营简称搜索，仅供比较，未核实成分股。"));
	if (horizon === "recent") notes.push(...recentPairs(plan, current, day));
	else if (batches.length) {
		const closed = current.some(r => r.source.view === "trade_calendar" && r.source.market === "hs" &&
			r.date === day && /^(否|false|0|休市)$/i.test(r.cells.isTrading));
		if (closed) notes.push("当日休市，不解读盘中变化。");
		else {
			const report = minuteComparison(plan, day, current, data);
			if (report.text) {
				notes.push("分时不复权。minute_pct 为分钟末 last 相对各自昨收的百分比，low/high 为该分钟内极值。仅按相同 time 比较。首次翻红按分钟末判断。末条不代表收盘确认。",
					index(report.text, codes));
				for (const row of current) {
					if (!row.code || row.date !== day || !(row.source.tool === "tunmeng_news" || row.source.view === "notice_list")) continue;
					const turn = report.turns.get(row.code);
					const event = row.time?.match(/[ T](\d\d:\d\d)/)?.[1];
					if (day === today && event && event > cutoff) notes.push(row.id + " 晚于提问时点，不作解释。");
					else if (turn && event && event >= turn) notes.push(row.id + " 发布时间不早于 " + turn + "，无法解释此前转折。");
				}
			}
			notes.push(...report.issues);
		}
	} else notes.push("当前市场未做分钟对照，仅使用实际取得的报价、日线和事件。");
	return notes.join("\n") + "\n\n" + evidence;
}
