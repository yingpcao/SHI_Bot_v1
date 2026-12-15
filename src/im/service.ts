import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LOGS, ROOT, STATE, log } from "../core/config.ts";
import { Lock, loadJson, pidAlive, saveJson } from "../core/storage.ts";
import type { ConnectionStatus, IMPlatform } from "./handler.ts";

const platforms = {
	feishu: {
		label: "飞书", statusFile: "bot-status.json",
		async load() {
			const { feishuCredentials, connectFeishu } = await import("../adapters/feishu/index.ts");
			return { credentials: feishuCredentials, connect: connectFeishu };
		},
	},
	dingtalk: {
		label: "钉钉", statusFile: "dingtalk-bot-status.json",
		async load() {
			const { dingtalkCredentials, connectDingTalk } = await import("../adapters/dingtalk/index.ts");
			return { credentials: dingtalkCredentials, connect: connectDingTalk };
		},
	},
} satisfies Record<IMPlatform, { label: string; statusFile: string; load(): Promise<{
	credentials(): unknown; connect(onStatus: (status: ConnectionStatus) => void): Promise<{ disconnect(): void }>;
}> }>;

function isPlatform(name: string | undefined): name is IMPlatform {
	return name !== undefined && Object.hasOwn(platforms, name);
}

const START_TIMEOUT_MS = 180_000;
const RECOVERY_TIMEOUT_MS = 120_000;

interface StatusMessage {
	type: "shi-im-status";
	status: ConnectionStatus;
}

function parseStatus(message: unknown): ConnectionStatus | undefined {
	if (!message || typeof message !== "object") return;
	const { type, status } = message as Partial<StatusMessage>;
	if (type === "shi-im-status" && status &&
		["connecting", "connected", "disconnected", "error"].includes(status)) return status;
}

function reportStatus(status: ConnectionStatus): void {
	if (!process.connected || !process.send) return;
	const message: StatusMessage = { type: "shi-im-status", status };
	process.send(message, () => {}); // A dying supervisor cannot receive status.
}

/** SDK owns the socket heartbeat; the supervisor bounds startup and recovery. */
function createWatchdog(startedAt: number, label: string) {
	let everConnected = false;
	let deadline: number | undefined = startedAt + START_TIMEOUT_MS;
	return {
		observe(status: ConnectionStatus, now: number) {
			if (status === "connected") {
				everConnected = true;
				deadline = undefined;
			} else if (status === "error") {
				deadline = now;
			} else if (deadline === undefined) {
				deadline = now + RECOVERY_TIMEOUT_MS;
			}
			// A retry must not extend the original deadline.
		},
		expired(now: number) {
			if (deadline === undefined || now < deadline) return;
			return everConnected ? `${label}断线后超时未恢复或连接不可用` : `${label}启动未建立可用连接`;
		},
	};
}

export async function runBot(args: string[]) {
	const requested = args[0];
	const explicitPlatform = isPlatform(requested);
	const platform = explicitPlatform ? requested : "feishu";
	const [action, ...extra] = explicitPlatform ? args.slice(1) : args;
	if (extra.length || (action !== undefined && action !== "status" && action !== "--child"))
		throw new Error("用法 npm run bot -- [feishu|dingtalk] [status]");
	const { label, statusFile: file, load } = platforms[platform];
	const statusFile = join(STATE, file);
	if (action === "status") {
		const status = loadJson<{ supervisor?: number }>(statusFile, {});
		const running = pidAlive(status.supervisor);
		console.log(JSON.stringify({ ...status, running, ...(!running ? { connection: "stopped" } : {}) }, null, 2));
		return;
	}
	const connector = await load();
	connector.credentials();
	if (action === "--child") {
		if (!process.connected) return;
		let client: { disconnect(): void } | undefined;
		const stop = () => { client?.disconnect(); process.exit(0); };
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		process.once("disconnect", stop);
		client = await connector.connect(reportStatus);
		return;
	}

	const lock = new Lock(`${platform}-bot`);
	lock.acquire();
	const ctl = new AbortController();
	const stop = () => ctl.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	const status = (connection: string, child?: number) => {
		try { saveJson(statusFile, { supervisor: process.pid, child, connection, updatedAt: new Date().toISOString() }); }
		catch { log(platform, "保存连接状态失败"); }
	};
	let backoff = 5_000;
	try {
		mkdirSync(LOGS, { recursive: true });
		console.log(`Shi ${label}长连接服务已启动，等待平台确认连接。Ctrl+C 停止。`);
		while (!ctl.signal.aborted) {
			const started = performance.now();
			await new Promise<void>(done => {
				const child = spawn(process.execPath, ["--import", "./src/boot.mjs", "./src/main.ts", "bot", platform, "--child"], {
					cwd: ROOT, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
				});
				const output = createWriteStream(join(LOGS, `${platform}-sdk.log`), { flags: "a" });
				output.on("error", () => log(platform, "SDK 日志写入失败"));
				child.stdout?.pipe(output, { end: false });
				child.stderr?.pipe(output, { end: false });
				const watch = createWatchdog(started, label);
				const terminate = () => { if (child.connected) child.disconnect(); };
				const timer = setInterval(() => {
					const reason = watch.expired(performance.now());
					if (!reason || child.killed || child.exitCode !== null) return;
					log(platform, reason);
					status("timeout", child.pid);
					child.kill();
				}, 1000);
				child.on("message", value => {
					const state = parseStatus(value);
					if (!state) return;
					watch.observe(state, performance.now());
					status(state, child.pid);
				});
				child.on("error", () => log(platform, "子进程启动失败"));
				child.once("close", () => {
					clearInterval(timer);
					ctl.signal.removeEventListener("abort", terminate);
					output.end();
					done();
				});
				ctl.signal.addEventListener("abort", terminate, { once: true });
				status("starting", child.pid);
			});
			if (ctl.signal.aborted) break;
			status("restarting");
			if (performance.now() - started > 600_000) backoff = 5_000;
			await delay(backoff, undefined, { signal: ctl.signal }).catch(() => {});
			backoff = Math.min(backoff * 2, 300_000);
		}
	} finally {
		status("stopped");
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		lock.release();
	}
}
