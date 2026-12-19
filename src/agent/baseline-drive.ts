import { existsSync } from "node:fs";
import { join } from "node:path";
import { CFG, ROOT, isDate } from "../core/config.ts";
import type { ConsultEvent, ConsultRun } from "../core/consult-runs.ts";
import { createScheduler, run } from "../core/exec.ts";
import { saveText } from "../core/storage.ts";
import { baselineFile, checksum, decodeBaseline, localBaseline, stocksDirectory } from "./baseline.ts";
import type { PublishedBaselineReader } from "./evidence.ts";
import { isAShareStock, normalizeCode } from "./market/tools.ts";

type ReadEvent = Extract<ConsultEvent, { event: "baseline_read" }>;
interface Candidate { id: string; name: string; date: string; modified: string; md5?: string }
type Index = Map<string, Candidate[]>;
type Invoke = (args: string[], signal: AbortSignal) => Promise<string>;

const script = join(ROOT, "scripts", "download_valuation_reports.py");
const token = join(ROOT, "scripts", "token.json");
const settings = CFG.baseline;
const budgetMs = 8_000;
export function driveEnabled() {
	return settings?.drive !== false && existsSync(token);
}

async function invoke(args: string[], signal: AbortSignal) {
	const folder = settings?.folder_id ? ["--folder-id", settings.folder_id] : [];
	const result = await run(settings?.python || "python", ["-B", script, ...folder, ...args], { signal, timeoutMs: budgetMs });
	// Never forward Python diagnostics, file IDs or OAuth details to the model or journal.
	if (result.code !== 0) throw new Error("云盘读取失败");
	return result.out;
}

function parseIndex(text: string): Index {
	const entries = JSON.parse(text);
	if (!Array.isArray(entries)) throw new Error("无效的云盘索引");
	const index: Index = new Map();
	for (const entry of entries) {
		if (!entry || typeof entry.id !== "string" || !/^[\w-]+$/.test(entry.id) || typeof entry.name !== "string") continue;
		const file = baselineFile(entry.name);
		if (!file || !isAShareStock(file.code)) continue;
		const candidates = index.get(file.code) ?? [];
		candidates.push({ id: entry.id, name: entry.name, date: file.date,
			modified: typeof entry.modified === "string" ? entry.modified : "",
			md5: typeof entry.md5 === "string" ? entry.md5.toLowerCase() : undefined });
		index.set(file.code, candidates);
	}
	for (const group of index.values())
		group.sort((a, b) => b.date.localeCompare(a.date) || b.modified.localeCompare(a.modified) || b.id.localeCompare(a.id));
	return index;
}

/** 同进程多轮、多股共用索引与在途下载。最后一位等待读取的调用方取消时才终止子进程。 */
export function createDriveSource(call: Invoke = invoke, refreshMs = 600_000) {
	const schedule = createScheduler(4);
	const active = new Map<string, { work: Promise<string>; controller: AbortController; users: number }>();
	let cached: { expires: number; index?: Index } | undefined;

	async function request(args: string[], signal: AbortSignal) {
		signal.throwIfAborted();
		const key = args.join(" ");
		let job = active.get(key);
		if (!job) {
			const controller = new AbortController();
			const work = schedule(async () => {
				controller.signal.throwIfAborted();
				return call(args, controller.signal);
			});
			job = { work, controller, users: 0 };
			active.set(key, job);
		}
		job.users++;
		let abort: () => void;
		const stop = new Promise<never>((_, reject) => {
			abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
		});
		try { return await Promise.race([job.work, stop]); }
		finally {
			signal.removeEventListener("abort", abort!);
			if (--job.users === 0) {
				active.delete(key);
				if (signal.aborted) job.controller.abort();
			}
		}
	}

	async function list(code: string, signal: AbortSignal) {
		if (!cached || cached.expires <= Date.now()) {
			try {
				const text = await request(["--baseline-index"], signal);
				if (!cached || cached.expires <= Date.now()) cached = { index: parseIndex(text), expires: Date.now() + refreshMs };
			} catch (error) {
				if (!signal.aborted) cached = { expires: Date.now() + 30_000 };
				throw error;
			}
		}
		if (!cached.index) throw new Error("云盘索引暂不可用");
		return cached.index.get(code) ?? [];
	}
	return { list, download: (id: string, signal: AbortSignal) => request(["--baseline-file", id], signal) };
}

const minutes = settings?.refresh_minutes ?? 10;
const sharedDrive = createDriveSource(invoke, Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : undefined);

export function createBaselineReader(
	audit?: ConsultRun | null,
	directory = stocksDirectory,
	drive: ReturnType<typeof createDriveSource> | null = driveEnabled() ? sharedDrive : null,
): PublishedBaselineReader {
	return {
		async readPublished(rawCode, asOf, signal) {
			if (signal?.aborted || !isDate(asOf)) return;
			let code: string;
			try { code = normalizeCode(rawCode); } catch { return; }
			const start = performance.now();
			const local = localBaseline(directory, code, asOf);
			const localDate = local?.report.evidenceThrough;
			let source: ReadEvent["source"] = local?.source ?? "none";
			let status: ReadEvent["status"] = "local_only";
			const timer = AbortSignal.timeout(budgetMs);
			const limit = signal ? AbortSignal.any([signal, timer]) : timer;
			try {
				if (!drive || !isAShareStock(code) || (source === "manual" && localDate === asOf)) return local?.report;
				const candidates = await drive.list(code, limit);
				status = local ? "current" : "missing";
				for (const file of candidates) {
					if (file.date > asOf) continue;
					if (localDate && file.date < localDate) break;
					if (file.date === localDate && (source === "manual" || local?.md5 === file.md5)) break;

					let text: string;
					try { text = await drive.download(file.id, limit); }
					catch {
						limit.throwIfAborted();
						status = "unavailable";
						continue; // 索引刷新前文件可能已移走，继续尝试上一份。
					}
					limit.throwIfAborted();
					const report = decodeBaseline(text, code, file.date, asOf);
					if (!report || (file.md5 && checksum(text) !== file.md5)) {
						status = "invalid";
						continue;
					}
					const stock = code.slice(2) + "." + code.slice(0, 2).toUpperCase();
					source = "drive";
					status = "updated";
					try { saveText(join(directory, stock, "drive", file.name), text); }
					catch { status = "cache_error"; }
					return report;
				}
				return local?.report;
			} catch {
				status = signal?.aborted ? "cancelled" : timer.aborted ? "timeout" : "unavailable";
				return signal?.aborted ? undefined : local?.report;
			} finally {
				audit?.record({ event: "baseline_read", source, status, durationMs: Math.round(performance.now() - start) });
			}
		},
	};
}
