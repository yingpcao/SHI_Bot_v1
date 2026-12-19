import { readFileSync } from "node:fs";
import { mock } from "node:test";
import { minuteInput, WESTOCK_TOOLS } from "../../src/agent/market/tools.ts";

// WeStock m1 extracts, frozen before comparison. Feed order is newest first.
// Use a deliberately unrelated m1 change_pct to catch borrowing a one-minute return.
export const day = "2026-12-16",
	stock = "sz001389",
	peer = "pt02101284";
export function minuteTable(name: "guanghe" | "hans", stock: string, peer: string) {
	const data = readFileSync(new URL(name + "-20261216.csv", import.meta.url), "utf8")
		.trim()
		.split(/\r?\n/)
		.slice(1);
	return [
		"| code | date | last | low | high | change_pct |",
		"| --- | --- | --- | --- | --- | --- |",
		...data.reverse().flatMap((line) => {
			const [time, ...numbers] = line.split(",");
			return [stock, peer].map(
				(code, i) => "| " + [code, day + " " + time + ":00", ...numbers.slice(i * 3, i * 3 + 3), "97"].join(" | ") + " |",
			);
		}),
	].join("\n");
}
export const minutes = minuteTable("guanghe", stock, peer);
export const quotes = [
	"| code | name | time | price | prev_close | change_percent | low | high |",
	"| --- | --- | --- | --- | --- | --- | --- | --- |",
	"| sz001389 | 广合科技 | 2026-12-16 | 86.61 | 84.55 | 2.44 | 81.8 | 89.3 |",
	"| pt02101284 | PCB概念 | 2026-12-16 | 1925.98 | 1916.48 | 0.5 | 1887.31 | 1957.79 |",
].join("\n");
export const news = [
	"| time | title |",
	"| --- | --- |",
	"| 2026-12-16 13:00:54 | 广合科技涨5.30% 三季报净利倍增+机构目标价看高37.6% |",
	"| 2026-12-16 09:30:29 | 广合科技12月15日获融资净买入450万元 环比增加149.62% |",
].join("\n");
export const flow = "| date | MainNetFlow |\n| --- | --- |\n| 2026-12-16 | 9362247 |\n| 2026-12-15 | -79043398.56 |";

export function frozenMarket() {
	const calls: string[] = [];
	const failOnce = new Set<string>();
	const tables: Record<string, string> = {
		tunmeng_market_search: "| code | name |\n| --- | --- |\n| sz001389 | 广合科技 |\n| pt02101284 | PCB概念 |",
		tunmeng_market_quotes: quotes,
		tunmeng_news: news,
		tunmeng_movement_compare: minutes,
		flow,
		trade_calendar: "| date | isTrading |\n| --- | --- |\n| 2026-12-16 | 是 |",
		kline: "| date | change_pct |\n| --- | --- |\n| 2026-12-15 | -1 |\n| 2026-12-16 | 2.44 |",
	};
	for (const def of [...WESTOCK_TOOLS, minuteInput]) {
		const original = def.prepare.bind(def);
		mock.method(def, "prepare", (raw: unknown) => {
			const call = original(raw);
			if (!call) return;
			const key = String(call.params.view || def.name);
			return {
				params: call.params,
				execute: async () => {
					calls.push(key);
					if (failOnce.delete(key)) throw new Error("模拟一次临时读取失败");
					return { content: [{ type: "text", text: tables[key] || "数据不足：查询无可用记录。" }], details: {} };
				},
			};
		});
	}
	return { calls, tables, failOnce, restore: () => mock.restoreAll() };
}
