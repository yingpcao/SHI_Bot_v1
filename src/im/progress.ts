import { INTAKE_TOPICS, type IntakeTopic } from "../agent/intake.ts";
import type { ConsultEvent } from "../core/consult-runs.ts";
import { log } from "../core/config.ts";
import type { IMPlatform, ReplyReceipt } from "./handler.ts";

export type ProgressCopy = { title: string; hint: string; state: "active" | "done" | "warning" };
export type ProgressWriter = (copy: ProgressCopy) => Promise<void>;
export const leaveHint = "可以先忙，答复会发到这里";

const categories = new Map([
	["tunmeng_movement_compare", "分时对照"],
	["tunmeng_market_quotes", "行情"], ["tunmeng_market_history", "走势"], ["tunmeng_market", "大盘"],
	["tunmeng_fundamentals", "公司资料"], ["tunmeng_events_risk", "事件资料"],
	["tunmeng_news", "资讯"], ["tunmeng_etf", "ETF 资料"], ["tunmeng_capital", "资金数据"],
	["tunmeng_expectations", "机构预期"], ["tunmeng_sector_chain", "行业资料"], ["tunmeng_macro", "宏观数据"],
]);

function duration(ms: number) {
	if (ms < 1000) return "不到 1 秒";
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return seconds + " 秒";
	const rest = seconds % 60;
	return Math.floor(seconds / 60) + " 分" + (rest ? " " + rest + " 秒" : "");
}

// Only refresh on an actual change, or occasionally to show elapsed time.
// Coalesce bursts of parallel market reads and never send a second status message.
export function trackProgress(platform: IMPlatform, write: ProgressWriter, queued: boolean, topic?: IntakeTopic) {
	const received = Date.now();
	const label = topic ? INTAKE_TOPICS[topic].button : "Shi";
	const sources = new Set<string>();
	let phase = "正在分析";
	let outcome: string | undefined;
	let timer: NodeJS.Timeout | undefined;
	let due = Infinity;
	let last = 0;
	let previous = "";
	let stopped = false;
	let sending: Promise<void> | undefined;
	let failures = 0;
	let creationFailed = false;

	function status(): ProgressCopy {
		const ms = Date.now() - received;
		const elapsed = "已用 " + duration(ms);
		const title = label + " · " + (queued ? "排队中" : phase);
		const hint = queued ? "正在处理前面的问题" :
			sources.size > 2 ? "已查到 " + sources.size + " 类资料" :
			sources.size ? "已查到" + [...sources].join("、") :
			leaveHint;
		const reminder = ms >= 60_000 && hint !== leaveHint ? " · 可先忙" : "";
		return { title, hint: hint + "\n" + elapsed + reminder, state: "active" };
	}

	async function publish(copy: ProgressCopy, creating = false) {
		try {
			await write(copy);
			failures = 0;
		} catch {
			// No retries of an unconfirmed create. A later final update is safe on an existing card.
			if (++failures === 1) log(platform, "咨询进度更新未确认，正常发送答复");
			if (creating) creationFailed = true;
			if (creationFailed || failures >= 2) stop();
		}
	}

	function schedule(at: number) {
		if (stopped || at >= due) return;
		clearTimeout(timer);
		due = at;
		timer = setTimeout(refresh, Math.max(0, at - Date.now()));
		timer.unref();
	}
	function refresh() {
		due = Infinity;
		if (stopped) return;
		if (sending) { schedule(Date.now() + 1000); return; }
		const copy = status();
		const key = copy.title + "|" + [...sources].join();
		if (key !== previous || Date.now() - last >= 30_000) {
			last = Date.now();
			sending = publish(copy, !topic && !previous).finally(() => { sending = undefined; });
			previous = key;
		}
		schedule(last + 30_000);
	}
	function changed() {
		if (previous) schedule(Math.max(last + 5_000, Date.now() + 350));
	}
	function stop() {
		stopped = true;
		clearTimeout(timer);
	}

	schedule(received + (queued ? 1_000 : topic ? 3_000 : 2_000));
	return {
		observe(event: ConsultEvent) {
			if (event.event === "consultation_end") { outcome = event.outcome; return; }
			if (stopped) return;
			if (event.event === "dequeued") {
				queued = false;
			} else if (event.event === "market_read") {
				const category = categories.get(event.tool);
				if (!category || !event.usable) return;
				sources.add(category);
				phase = "核对资料";
			} else if (event.event === "tool_start") {
				if (event.tool === "tunmeng_market_search" || event.tool === "tunmeng_resolve_subject") phase = "核对代码";
				else if (event.tool === "tunmeng_sector_profile") phase = "核对行业与概念";
				else if (event.tool === "tunmeng_market_quotes") phase = "获取报价";
				else if (event.tool === "tunmeng_submit") phase = "核对答复";
				else if (event.tool === "tunmeng_calculate") phase = "复算指标";
				else if (categories.has(event.tool)) phase = "正在查" + categories.get(event.tool);
				else if (event.tool === "tunmeng_plan") phase = "分析问题";
				else return;
			} else if (event.event === "model_retry") phase = "正在重试";
			else if (event.event === "model_turn") phase = sources.size ? "分析资料" : "正在分析";
			else if (event.event === "submit_retry") phase = "补核答复";
			else return;
			changed();
		},
		stop,
		async finish(delivery: ReplyReceipt["status"], answered: boolean) {
			stop();
			const took = duration(Date.now() - received);
			await sending;
			if (creationFailed || (!topic && !previous)) return;
			const done = answered && delivery === "sent";
			const title = delivery === "partial" ? "仅部分送达" : delivery !== "sent" ? "发送未确认" :
				done ? outcome === "partial" ? "已发阶段结果" : "已回复" : outcome === "timeout" ? "咨询超时" : "未完成";
			const hint = delivery !== "sent" ? "如未收到完整答复，请重试。" :
				done ? "答复已发到本会话" : "可缩小日期范围或换个问法再试";
			await publish({ title: label + " · " + title, hint: hint + "\n用时 " + took, state: done ? "done" : "warning" });
		},
	};
}
