import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { STATE } from "./config.ts";

export function loadJson<T>(p: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(p, "utf8"));
	} catch {
		return fallback;
	}
}

const renameDelays = [10, 20, 40, 80, 160, 160, 160];
const renameWait = new Int32Array(new SharedArrayBuffer(4));

function replaceJsonFile(tmp: string, target: string): void {
	for (let attempt = 0; ; attempt++) {
		try { fs.renameSync(tmp, target); return; }
		catch (error) {
			// Other Windows processes may briefly hold the destination open. Retry only
			// the same atomic rename: seven retries, 630 ms total backoff, no unlink gap.
			if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") || attempt === renameDelays.length)
				throw error;
			Atomics.wait(renameWait, 0, 0, renameDelays[attempt]);
		}
	}
}

export function saveJson(p: string, obj: unknown): void {
	saveText(p, JSON.stringify(obj, null, 1));
}

export function saveText(p: string, text: string): void {
	fs.mkdirSync(path.dirname(p), { recursive: true });
	const tmp = p + "." + randomUUID() + ".tmp";
	try {
		fs.writeFileSync(tmp, text, "utf8");
		replaceJsonFile(tmp, p);
	} catch (error) {
		try { fs.rmSync(tmp, { force: true }); }
		catch { /* Preserve the original write/replace error if cleanup is also blocked. */ }
		throw error;
	}
}

export function pidAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: any) {
		return e?.code === "EPERM";
	}
}

/** 跨进程文件锁。持有者进程退出后释放过期锁。 */
export class Lock {
	readonly file: string;
	constructor(name: string, stateDir = STATE) {
		this.file = `${stateDir}/${name}.lock`;
	}
	acquire(): void {
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		for (let attempt = 0; attempt < 2; attempt++) {
			try { fs.writeFileSync(this.file, String(process.pid), { flag: "wx" }); return; }
			catch (e: any) { if (e.code !== "EEXIST") throw e; }
			let pid: number;
			try { pid = Number(fs.readFileSync(this.file, "utf8").trim()); }
			catch { continue; }
			// 活进程的锁不因耗时较长而失效；刚创建的空锁可能尚未写完。
			if (pidAlive(pid) || (!pid && Date.now() - fs.statSync(this.file).mtimeMs < 5000)) throw new Error(`已有任务在运行（${this.file}，pid ${pid}）`);
			try { fs.unlinkSync(this.file); } catch {}
		}
		throw new Error(`无法获取锁 ${this.file}`);
	}
	release(): void {
		try {
			if (Number(fs.readFileSync(this.file, "utf8").trim()) === process.pid) fs.rmSync(this.file);
		} catch {}
	}
}

