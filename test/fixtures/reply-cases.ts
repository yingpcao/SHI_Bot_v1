import { mock } from "node:test";
import type { PublishedBaselineReader } from "../../src/agent/evidence.ts";
import { WESTOCK_TOOLS } from "../../src/agent/market/tools.ts";

// Frozen excerpts from the two reported answers. Never supplement them from today's stocks/ or WeStock.
export const deye = {
	name: "德业股份", code: "sh605117", peer: "pt01801735", peerName: "光伏设备", day: "2026-12-15",
	quote: "| code | name | time | price | price_currency | chg_10d | pe_ratio | dividend_ratio_ttm |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n" +
		"| sh605117 | 德业股份 | 2026-12-15 | 64.65 | CNY | -14.81 | 16.15 | 4.46 |\n| pt01801735 | 光伏设备 | 2026-12-15 | - | - | -4.08 | - | - |",
	technical: "| code | date | MA_20 |\n| --- | --- | --- |\n| sh605117 | 2026-12-15 | 73.521 |",
	flow: "| code | MainNetFlow10D |\n| --- | --- |\n| sh605117 | -275999041.00 |",
	chip: "| code | date | chipProfitRate |\n| --- | --- | --- |\n| sh605117 | 2026-12-15 | 2.51 |",
	finance: "| code | GrossIncomeRatio |\n| --- | --- |\n| sh605117 | 36.4533 |",
	consensus: "",
	news: "| time | title |\n| --- | --- |\n| 2026-12-14 15:31:46 | 德业股份主力净流出1.50亿 宁波子公司火灾冲击短期交付预期 |",
};
export const hans = {
	name: "大族激光", code: "sz002008", peer: "sz399001", peerName: "深证成指", day: "2026-12-16",
	quote: "| code | name | time | price | price_currency | chg_60d | pe_ratio | high_52week |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n" +
		"| sz002008 | 大族激光 | 2026-12-16 | 51.65 | CNY | -44.82 | 21.24 | 168.08 |\n| sz399001 | 深证成指 | 2026-12-16 | - | - | -18.39 | - | - |",
	technical: "| code | date | MA_60 | BOLL_LOWER |\n| --- | --- | --- | --- |\n| sz002008 | 2026-12-16 | 61.174 | 42.53 |",
	flow: "| code | MainNetFlow10D |\n| --- | --- |\n| sz002008 | -321081088 |",
	chip: "| code | date | chipAvgCost |\n| --- | --- | --- |\n| sz002008 | 2026-12-16 | 52.48 |",
	finance: "| code | NPParentCompanyYOY | NetOperateCashFlow |\n| --- | --- | --- |\n| sz002008 | 152.1916 | 226591913.04 |",
	consensus: "| code | pe | 机构覆盖家数 |\n| --- | --- | --- |\n| sz002008 | 11.79 | 0 |",
	news: "",
};
export const published: PublishedBaselineReader = {
	async readPublished(code) {
		if (code !== deye.code) return;
		return {
			code, version: "v1.0", publishedOn: "2026-12-14", evidenceThrough: "2026-12-08",
			shareableSummary: "| code | date | currency | 情景 | 合理价值区间 | 成立条件 |\n| --- | --- | --- | --- | --- | --- |\n" +
				"| sh605117 | 2026-12-08 | CNY | S2：基准增长 | 69.73–92.64 元/股（中枢 79.54 元/股） | 户储逆变器维持 ~20% 全球份额稳健增长 + 工商储（16GWh）与马来西亚基地（2027 初投产）顺畅放量对冲关税 + 综合毛利率企稳于 32.5%–33.5% + AIDC 不计入 |",
		};
	},
};

export function mockMarket(sample: typeof deye) {
	const tables: Record<string, string> = {
		tunmeng_market_search: `| code | name |\n| --- | --- |\n| ${sample.code} | ${sample.name} |\n| ${sample.peer} | ${sample.peerName} |`,
		tunmeng_market_quotes: sample.quote, tunmeng_news: sample.news,
		technical: sample.technical, chip: sample.chip, flow: sample.flow, finance: sample.finance, consensus: sample.consensus,
	};
	for (const def of WESTOCK_TOOLS) {
		const original = def.prepare.bind(def);
		mock.method(def, "prepare", (raw: unknown) => {
			const call = original(raw);
			if (!call) return;
			const key = String(call.params.view || def.name);
			const result = tables[key] || "数据不足：查询无可用记录。";
			return { params: call.params, execute: async () => ({ content: [{ type: "text", text: result }], details: {} }) };
		});
	}
	return () => mock.restoreAll();
}
