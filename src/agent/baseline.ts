import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, isDate } from "../core/config.ts";
import { normalizeCode } from "./market/tools.ts";
import type { PublishedBaseline, PublishedBaselineReader } from "./evidence.ts";

interface BaselineScenario { id: string; name: string; range: string; conditions?: string }
interface BaselineCheck { id: string; kind?: string; window?: string; condition: string; rule?: unknown }
type BaselineGap = string | { item: string; quote?: string };
interface BaselineDocument {
	code: string; name: string; date: string; asOf: string; version: string; currency: string;
	type?: string; thesis?: string; imported: string;
	scenarios: BaselineScenario[]; checks?: BaselineCheck[]; gaps?: BaselineGap[];
}

const filePattern = /^VALUATION_BASELINE-([^\\/:*?"<>|\x00-\x1f]+)-([0-9A-Za-z.]+)-(\d{4}-\d{2}-\d{2})\.json$/i;
const rangePattern = /\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?/;
const cell = (value: string) => value.replace(/\|/g, "｜").replace(/[\r\n]+/g, " ").trim();

const optionalString = (value: unknown) => value === undefined || typeof value === "string";
function validGap(gap: unknown): gap is BaselineGap {
	if (typeof gap === "string") return Boolean(gap.trim());
	return Boolean(gap && typeof gap === "object" && !Array.isArray(gap) &&
		"item" in gap && typeof gap.item === "string" && gap.item.trim() &&
		(!("quote" in gap) || optionalString(gap.quote)));
}

function parseDocument(raw: unknown, code: string, fileDate: string, asOf: string): BaselineDocument | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const doc = raw as Partial<BaselineDocument>;
	if (typeof doc.code !== "string" || typeof doc.name !== "string" || !doc.name.trim()) return undefined;
	try { if (normalizeCode(doc.code) !== code) return undefined; } catch { return undefined; }
	if (doc.date !== fileDate || !isDate(fileDate) || fileDate > asOf) return undefined;
	if (typeof doc.asOf !== "string" || !doc.asOf.startsWith(fileDate)) return undefined;
	// 文件存在即视为已发布；imported 承担发布门禁，晚于本轮日期的档案不得引用。
	if (typeof doc.imported !== "string" || !isDate(doc.imported) || doc.imported < fileDate || doc.imported > asOf) return undefined;
	if (typeof doc.version !== "string" || !doc.version.trim() || typeof doc.currency !== "string" || !doc.currency.trim()) return undefined;
	if (!optionalString(doc.type) || !optionalString(doc.thesis)) return undefined;
	if (!Array.isArray(doc.scenarios) || !doc.scenarios.length || doc.scenarios.some(s =>
		!s || typeof s.id !== "string" || !s.id.trim() || typeof s.name !== "string" || !s.name.trim() ||
		typeof s.range !== "string" || !rangePattern.test(s.range) || !optionalString(s.conditions))) return undefined;
	if (doc.checks !== undefined && (!Array.isArray(doc.checks) || doc.checks.some(c =>
		!c || typeof c.id !== "string" || !c.id.trim() || typeof c.condition !== "string" || !c.condition.trim() ||
		!optionalString(c.kind) || !optionalString(c.window)))) return undefined;
	if (doc.gaps !== undefined && (!Array.isArray(doc.gaps) || !doc.gaps.every(validGap))) return undefined;
	return doc as BaselineDocument;
}

function renderSummary(doc: BaselineDocument, compact: boolean): string {
	const limit = (value: string | undefined, max: number) => {
		const text = cell(value ?? "");
		return compact && text.length > max ? text.slice(0, max) + "…" : text;
	};
	const code = normalizeCode(doc.code);
	const scenario = (s: BaselineScenario) => {
		const name = cell(s.name), id = cell(s.id);
		return name.startsWith(id) && /^[\s：:]/.test(name.slice(id.length)) ? name : id + " " + name;
	};
	const lines = [
		`估值日 ${doc.date}｜资料截至 ${cell(doc.asOf)}｜${cell(doc.currency)}｜${cell(doc.version)}${doc.type ? "｜" + cell(doc.type) : ""}`,
		doc.thesis ? "核心判断：" + limit(doc.thesis, 300) : "",
		"",
		"| code | date | currency | 情景 | 合理价值区间 | 成立条件 |",
		"| --- | --- | --- | --- | --- | --- |",
		...doc.scenarios.map(s => `| ${code} | ${doc.date} | ${cell(doc.currency)} | ${scenario(s)} | ${cell(s.range)} | ${limit(s.conditions, 120)} |`),
	];
	if (doc.checks?.length) lines.push("", "| code | date | 核验 | 类型 | 窗口 | 触发条件 |", "| --- | --- | --- | --- | --- | --- |",
		...doc.checks.map(c => `| ${code} | ${doc.date} | ${cell(c.id)} | ${cell(c.kind ?? "")} | ${cell(c.window ?? "")} | ${limit(c.condition, 120)} |`));
	// 对象格式的 quote 仅作报告内部溯源，咨询摘要只取缺口名称。
	if (doc.gaps?.length) lines.push("", ...doc.gaps.map(g => "基线缺口：" + limit(typeof g === "string" ? g : g.item, 160)));
	return lines.filter(line => line !== undefined).join("\n").replace(/\n{3,}/g, "\n\n");
}

export function baselineFile(name: string) {
	const match = filePattern.exec(name);
	if (!match || !isDate(match[3])) return;
	try { return { code: normalizeCode(match[2]), date: match[3] }; } catch { return; }
}

/** 同一份发布规则用于本地文件和未落盘的云端候选。 */
export function decodeBaseline(text: string, code: string, date: string, asOf: string): PublishedBaseline | undefined {
	let doc: BaselineDocument | undefined;
	try { doc = parseDocument(JSON.parse(text.replace(/^\uFEFF/, "")), code, date, asOf); }
	catch { return; }
	if (!doc) return;
	let summary = renderSummary(doc, false);
	if (summary.length > 5800) summary = renderSummary(doc, true);
	const rules = Object.fromEntries((doc.checks ?? []).filter(c => c.rule !== undefined).map(c => [c.id, c.rule]));
	return { code, version: doc.version, publishedOn: doc.imported, evidenceThrough: doc.date, shareableSummary: summary, rules };
}

export const stocksDirectory = join(ROOT, "stocks");
export const checksum = (text: string) => createHash("md5").update(text).digest("hex");

/** 同一代码可能有前缀和后缀两种目录名。合并择新，同日优先人工发布的文件。 */
export function localBaseline(directory: string, code: string, asOf: string) {
	let entries;
	try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
	const candidates: { path: string; date: string; managed: boolean }[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		try { if (normalizeCode(entry.name) !== code) continue; } catch { continue; }
		const stock = join(directory, entry.name);
		for (const dir of [stock, join(stock, "drive")]) {
			let files;
			try { files = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
			for (const file of files) {
				const info = file.isFile() && baselineFile(file.name);
				if (info && info.code === code && info.date <= asOf)
					candidates.push({ path: join(dir, file.name), date: info.date, managed: dir !== stock });
			}
		}
	}
	candidates.sort((a, b) => b.date.localeCompare(a.date) || Number(a.managed) - Number(b.managed));
	for (const candidate of candidates) {
		try {
			const text = readFileSync(candidate.path, "utf8");
			const report = decodeBaseline(text, code, candidate.date, asOf);
			if (report) return candidate.managed
				? { report, source: "cache" as const, md5: checksum(text) }
				: { report, source: "manual" as const };
		} catch { continue; }
	}
}

export function createLocalBaselineReader(directory = stocksDirectory): PublishedBaselineReader {
	return {
		async readPublished(rawCode, asOf, signal) {
			if (signal?.aborted || !isDate(asOf)) return;
			let code: string;
			try { code = normalizeCode(rawCode); } catch { return; }
			return localBaseline(directory, code, asOf)?.report;
		},
	};
}
