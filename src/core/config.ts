import fs from "node:fs";
import { join } from "node:path";
import { ROOT } from "./project.ts";

export { ROOT };
export const STATE = join(ROOT, "state");
export const LOGS = join(ROOT, "logs");
export interface IMAccessSettings {
	enabled?: boolean;
	allowed_chats?: string[];
	allowed_users?: string[];
}
export interface FeishuSettings extends IMAccessSettings {
	domain?: "feishu" | "lark";
}
interface DingTalkSettings extends IMAccessSettings {
	client_id?: string;
	client_secret?: string;
	card_template_id?: string;
}
interface Settings {
	pi?: { model?: string; thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" };
	feishu?: FeishuSettings;
	dingtalk?: DingTalkSettings;
	westock?: { executable?: string };
	baseline?: { drive?: boolean; python?: string; folder_id?: string; refresh_minutes?: number };
}

function readSettings(): Settings {
	try { return JSON.parse(fs.readFileSync(join(ROOT, "config.json"), "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}
export const CFG = readSettings();
const china = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short" });
export const today = (time = new Date()) => china.format(time);
export const isDate = (s: string) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

export function log(name: string, message: string): void {
	try {
		fs.mkdirSync(LOGS, { recursive: true });
		fs.appendFileSync(join(LOGS, name + ".log"), new Date().toISOString() + " " + message + "\n");
	} catch { console.error("日志写入失败", name); }
}
