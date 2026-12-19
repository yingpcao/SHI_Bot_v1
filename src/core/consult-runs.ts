import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { IntakeTopic } from "../agent/intake.ts";
import type { ReplyMode } from "../agent/reply/templates.ts";
import { ROOT, log } from "./config.ts";
import { Lock, loadJson, pidAlive, saveJson } from "./storage.ts";

type Source = "cli" | "terminal" | "feishu" | "dingtalk" | "sdk";
type Outcome = "answered" | "partial" | "unanswered" | "timeout" | "cancelled" | "expired" | "empty" | "failed" | "interrupted";
type Delivery = "delivered" | "partial" | "failed" | "not_attempted";
export type ConsultEvent =
	| { event: "started" | "dequeued" | "host_start" | "model_turn" | "submit_retry" | "delivery_start" | "state_save_failed" }
	| { event: "attachments_read"; images: number; documents: number; skipped: number }
	| { event: "intake_submitted"; topic: IntakeTopic }
	| { event: "reply_profile"; kind: "direct" | "decision"; mode: ReplyMode; horizon?: "today" | "recent" }
	| { event: "subject_check"; source: string; stage: "resolve" | "plan" | "submit" | "finish"; count: number; accepted: boolean }
	| { event: "model_retry"; attempt: number; delayMs: number }
	| { event: "model_timing"; firstDeltaMs?: number; durationMs: number; inputTokens: number; outputTokens: number; cacheRead: number }
	| { event: "brief_evidence"; originalChars: number; shownChars: number }
	| { event: "brief_next_step"; supported: boolean }
	| { event: "entry_recovered"; codes: string[] }
	| { event: "tool_start"; tool: string }
	| { event: "tool_end"; tool: string; failed: boolean; durationMs?: number }
	| { event: "reply_check"; accepted: boolean; dropped: number; codes: string[] }
	| { event: "reply_partial"; facts: number; retainedAnalysis: number }
	| { event: "market_read"; tool: string; view?: string; usable: boolean; durationMs: number; issue?: string; cached?: boolean }
	| { event: "baseline_read"; source: "manual" | "cache" | "drive" | "none"; durationMs: number;
		status: "local_only" | "current" | "missing" | "updated" | "invalid" | "unavailable" | "timeout" | "cancelled" | "cache_error" }
	| { event: "consultation_error"; reason: "host_setup" | "host_dispose" | "timeout" | "model_error" | "runtime" }
	| { event: "consultation_end"; outcome: Outcome }
	| { event: "finished"; delivery: Delivery };

interface Summary {
	schema: 1;
	id: string;
	source?: Source;
	deep?: boolean;
	messageHash?: string;
	startedAt: string;
	finishedAt?: string;
	durationMs?: number;
	consultation: "pending" | Outcome;
	delivery: Delivery;
	droppedEvents?: number;
}

export interface ConsultRun {
	readonly id: string;
	record(event: ConsultEvent): void;
	setOutcome(outcome: Outcome): void;
	finish(delivery?: Delivery): void;
}

const runName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(\d+)_[\da-f-]{36}$/;
const hour = 3_600_000;
const workspace = () => resolve(ROOT, process.env.SHI_WORKSPACE_DIR || "_workspace");

export function startConsultRun(source: Source, deep = false, messageId?: string, observe?: (event: ConsultEvent) => void): ConsultRun | null {
	const startedAt = new Date().toISOString();
	const start = performance.now();
	const id = `${startedAt.replace(/[:.]/g, "-")}_${process.pid}_${randomUUID()}`;
	const root = workspace();
	const runs = join(root, "runs");
	const directory = join(runs, id);
	const summaryPath = join(directory, "summary.json");
	const auditPath = join(directory, "audit.jsonl");
	const summary: Summary = { schema: 1, id, source, deep, startedAt, consultation: "pending", delivery: "not_attempted" };
	if (messageId) summary.messageHash = createHash("sha256").update(messageId).digest("hex");
	try {
		mkdirSync(runs, { recursive: true, mode: 0o700 });
		mkdirSync(directory, { mode: 0o700 });
		saveJson(summaryPath, summary);
	} catch {
		log("consult", `创建咨询日志失败｜run=${id}`);
		return null;
	}

	let finished = false;
	let count = 0;
	let dropped = 0;
	function record(event: ConsultEvent) {
		if (finished) return;
		// Observe only the typed audit metadata, never the prompt, tool payloads or model output.
		try { observe?.(event); } catch { /* UI feedback cannot interrupt the consultation. */ }
		if (count++ >= 400 && event.event !== "finished") { dropped++; return; }
		try { appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 }); }
		catch {
			if (!dropped) log("consult", `追加咨询日志失败｜run=${id}`);
			dropped++;
		}
	}
	record({ event: "started" });
	return {
		id,
		record,
		setOutcome(outcome) {
			if (finished || summary.consultation !== "pending") return;
			summary.consultation = outcome;
			record({ event: "consultation_end", outcome });
		},
		finish(delivery = "not_attempted") {
			if (finished) return;
			record({ event: "finished", delivery });
			finished = true;
			const final: Summary = { ...summary, delivery, finishedAt: new Date().toISOString(),
				durationMs: Math.round(performance.now() - start),
				consultation: summary.consultation === "pending" ? "interrupted" : summary.consultation };
			if (dropped) final.droppedEvents = dropped;
			try {
				saveJson(summaryPath, final);
				moveToArchive(root, directory, id);
			} catch { log("consult", `归档咨询日志失败｜run=${id}`); }
		},
	};
}

function moveToArchive(root: string, directory: string, id: string) {
	const archive = join(root, "archive");
	mkdirSync(archive, { recursive: true, mode: 0o700 });
	renameSync(directory, join(archive, id));
}

function listRuns(directory: string) {
	try { return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && runName.test(entry.name)); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export function collectConsultRuns(now = Date.now()) {
	const root = workspace();
	const lock = new Lock("logs-gc", root);
	const runs = join(root, "runs");
	const archive = join(root, "archive");
	const report = { recovered: 0, removed: 0, failed: [] as string[] };
	lock.acquire();
	try {
		for (const { name } of listRuns(runs)) {
			const pid = Number(runName.exec(name)?.[1]);
			if (pidAlive(pid)) continue;
			const directory = join(runs, name);
			const summaryPath = join(directory, "summary.json");
			try {
				const info = statSync(directory);
				if (now - info.mtimeMs < 24 * hour) continue;
				const summary = loadJson<Summary | null>(summaryPath, null);
				if (summary?.schema !== 1 || summary.id !== name || !summary.finishedAt) {
					saveJson(summaryPath, { ...summary, schema: 1, id: name, startedAt: summary?.startedAt ?? info.birthtime.toISOString(),
						finishedAt: new Date(now).toISOString(), consultation: "interrupted", delivery: "not_attempted" } satisfies Summary);
				}
				moveToArchive(root, directory, name);
				report.recovered++;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") report.failed.push(name);
			}
		}
		for (const { name } of listRuns(archive)) {
			const directory = join(archive, name);
			const summary = loadJson<Summary | null>(join(directory, "summary.json"), null);
			if (summary?.schema !== 1 || summary.id !== name || !summary.finishedAt ||
				!(now - Date.parse(summary.finishedAt) >= 30 * 24 * hour)) continue;
			try { rmSync(directory, { recursive: true, force: true }); report.removed++; }
			catch { report.failed.push(name); }
		}
	} finally { lock.release(); }
	return report;
}
