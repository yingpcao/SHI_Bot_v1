import { spawn } from "node:child_process";
import { ROOT } from "./config.ts";

export interface RunResult {
	code: number;
	out: string;
	err: string;
	timedOut: boolean;
}

export function run(
	cmd: string,
	args: string[],
	opts: { input?: string; timeoutMs?: number; cwd?: string; shell?: boolean; env?: Record<string, string> } = {},
): Promise<RunResult> {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd ?? ROOT,
			shell: opts.shell ?? false,
			windowsHide: true,
			env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", ...opts.env },
		});
		let out = "";
		let err = "";
		let timedOut = false;
		child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
		child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, opts.timeoutMs ?? 120_000);
		child.on("error", (e) => {
			clearTimeout(timer);
			resolve({ code: -1, out, err: err + String(e), timedOut });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: timedOut ? -9 : (code ?? -1), out, err, timedOut });
		});
		if (opts.input !== undefined) child.stdin.end(opts.input);
		else child.stdin.end();
	});
}
