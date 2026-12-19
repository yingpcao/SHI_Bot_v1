import { issueResult, readIssue, type ReadIssue } from "./cli.ts";
import { WESTOCK_TOOLS, minuteInput, normalizeCode, type WestockResult, type WestockToolName } from "./tools.ts";
import type { ToolEvidence } from "../evidence.ts";
import type { ConsultRun } from "../../core/consult-runs.ts";
import { createScheduler } from "../../core/exec.ts";
import { parseTable } from "./table.ts";

export interface MarketCall {
	tool: WestockToolName;
	params: Record<string, unknown>;
}
export type ReadCall = MarketCall | { tool: typeof minuteInput.name; params: Record<string, unknown> };

const definitions = new Map([...WESTOCK_TOOLS, minuteInput].map(definition => [definition.name, definition] as const));

type MarketResult = ToolEvidence & { issue?: ReadIssue; view?: string; codes: string[]; keyword?: string; usable: boolean };

export function extractSymbols(text: string): string[] {
	const pattern = /(?<![a-z\d_])(?:\d{6}\.(?:sh|sz|bj)|\d{5}\.hk|(?:sh|sz|bj)\d{6}|hk(?:\d{5}|HSI|HSTECH|HSCEI)|us\.?[a-z][a-z0-9.\-]{0,14}|t\d{4}|(?:ks|kq)\d{6}|(?:(?:sw[123]|area|style|indus)_)?pt[a-z0-9]{4,16}|fu[A-Z0-9]{1,12}|hf_[a-z0-9]{1,12}|r_hd[a-z0-9]{1,16}|fx[A-Z]{3,10})(?![a-z\d_])/gi;
	const matches = (text.match(pattern) ?? []).filter(value => !/^(user|usage|using|used|use|usd|fund|future|function|fundamentals)$/i.test(value));
	return [...new Set(matches.flatMap(value => {
		try { return [normalizeCode(value.replace(/\.$/, ""))]; } catch { return []; }
	}))];
}

const scheduled = createScheduler(6);
// Only successful exact directory lookups are reusable. Always re-index the
// result in this turn so all scope/market checks run again. Never cache prices.
const directories = new Map<string, { expires: number; result: WestockResult }>();

export function createMarketReader(canRead: (call: ReadCall) => string | undefined, audit?: ConsultRun | null,
	index?: (source: MarketResult & { market?: string; period?: string }) => string, directoryScope?: string) {
	const evidence: MarketResult[] = [];
	const cache = new Map<string, { result: Promise<WestockResult>; attempts: number; retryable?: boolean }>();
	let work = 0;
	const unavailable = (tool: string, message: string) => issueResult(readIssue("READ_BOUNDARY", tool, message, "answer_with_gaps"));
	const textOf = (result: WestockResult) => result.content.filter(item => item.type === "text").map(item => item.text).join("\n");

	async function read(tool: ReadCall["tool"], raw: unknown, signal?: AbortSignal): Promise<WestockResult> {
		const denied = canRead({ tool, params: raw && typeof raw === "object" ? { ...raw } : {} });
		if (denied) return unavailable(tool, denied);
		const definition = definitions.get(tool);
		if (!definition) return unavailable(tool, "WeStock 工具未注册。");
		const prepared = definition.prepare(raw);
		if (!prepared)
			return issueResult(readIssue("READ_ARGUMENT_ERROR", tool, "参数与 WeStock 工具定义不匹配。", "correct_arguments"));
		const { params, execute } = prepared;
		const key = JSON.stringify([tool, Object.keys(params).sort().map(name => [name, params[name]])]);
		const directoryKey = directoryScope && tool === "tunmeng_market_search" && typeof params.keyword === "string"
			? JSON.stringify([directoryScope, key]) : undefined;
		const prior = cache.get(key);
		if (prior && !(prior.retryable && prior.attempts < 2)) return prior.result;
		if (work++ >= 90) return unavailable(tool, "本次查询额度已用完，请保留证据缺口。");
		const entry = { attempts: (prior?.attempts ?? 0) + 1, retryable: false, result: scheduled(async () => {
			if (signal?.aborted) return unavailable(tool, "本轮咨询已结束。");
			const started = performance.now();
			const cached = directoryKey ? directories.get(directoryKey) : undefined;
			const hit = cached && cached.expires > Date.now() ? cached.result : undefined;
			let result: WestockResult;
			try {
				// The scheduler can start synchronously. Let the in-flight entry
				// be constructed before updating it, including on cache hits.
				result = await Promise.resolve().then(() => hit ?? execute());
			} catch {
				result = issueResult(readIssue("READ_SOURCE_FAILED", tool, "WeStock 工具执行失败。", "retry_once"));
			}
			const { details } = result;
			const text = textOf(result);
			const view = typeof params.view === "string" ? params.view : undefined;
			const usable = Boolean(text.trim() && !result.isError && !details?.readIssue && !/数据不足：查询无可用记录。/.test(text));
			if (!hit && usable && directoryKey && text.length <= 12000 &&
				parseTable(text).some(r => r.code && r.name === params.keyword)) {
				if (directories.size >= 128) directories.delete(directories.keys().next().value!);
				directories.set(directoryKey, { expires: Date.now() + 300_000, result });
			}
			audit?.record({ event: "market_read", tool, view, usable, issue: details?.readIssue?.code,
				...(hit ? { cached: true } : {}), durationMs: Math.round(performance.now() - started) });
			// Only the reduced, date-checked comparison is indexed or made available for calculations.
			entry.retryable = details?.readIssue?.nextAction === "retry_once";
			if (tool === minuteInput.name) return result;
			const source = {
				tool, view, text, marketDate: details?.marketDate, issue: details?.readIssue, usable,
				codes: Array.isArray(params.codes) ? params.codes.map(normalizeCode) :
					typeof params.code === "string" ? [normalizeCode(params.code)] : [],
				keyword: typeof params.keyword === "string" ? params.keyword : undefined,
				market: typeof params.market === "string" ? params.market : undefined,
				period: typeof params.period === "string" ? params.period : undefined,
			};
			evidence.push(source);
			if (usable && index) return { ...result, content: [{ type: "text" as const, text: index(source) }] };
			return result;
		}) };
		cache.set(key, entry);
		return entry.result;
	}

	return {
		evidence,
		read,
		async batch(calls: MarketCall[], signal?: AbortSignal) {
			const results = await Promise.allSettled(calls.map(async ({ tool, params }) => {
				const result = await read(tool, params, signal);
				const text = textOf(result);
				return "### " + tool + " " + JSON.stringify(params) + "\n" + text.slice(0, 4400) +
					(text.length > 4400 ? "\n（摘录，可用同参数工具读取更长原结果）" : "");
			}));
			const count = Math.max(1100, Math.floor(64_000 / Math.max(calls.length, 1)));
			return results.map(result => result.status === "fulfilled" ? result.value.slice(0, count) : "该路查询失败，保留证据缺口。").join("\n\n");
		},
	};
}
