import type { EvidenceRow } from "../structured-reply.ts";

export const escapeText = (value: string) => value.replace(/[\\`*_<>\[\]|]/g, "\\$&").replace(/[\r\n]+/g, " ").trim();

const fields: Record<string, string> = {
	business: "主营业务", introduction: "公司简介", listedDate: "上市日期", industry: "所属行业", sector: "所属板块", NPParentCompanyCutYOY: "扣非归母净利润同比增幅",
	PeTTM: "行业滚动市盈率", PbLF: "行业市净率", PsTTM: "行业滚动市销率",
	NPParentCompanyOwnersTTM: "近十二个月归母净利润", OperatingRevenueTTM: "近十二个月营业收入",
	OperatingProfitTTM: "近十二个月营业利润", GrossProfitTTM: "近十二个月毛利润",
	price: "报价快照", prev_close: "昨收", close: "K 线收盘值", closePrice: "收盘序列值", change_percent: "涨跌幅",
	minute_pct: "分钟末较昨收", phase: "分时时点",
	open: "开盘价", low: "最低价", high: "最高价", high_52week: "52 周最高价", low_52week: "52 周最低价",
	pe_ratio: "市盈率", pe: "市盈率", pe_fwd: "预期市盈率", pe_lyr: "静态市盈率", pb_ratio: "市净率",
	dividend_ratio_ttm: "历史股息率（TTM）", dividend_ttm: "每股股息（TTM）", eps_ttm: "每股收益（TTM）",
	isTrading: "是否开市", title: "标题", nav: "单位净值", date: "数据日期", time: "数据时点", name: "名称",
	pledgeRatio: "质押比例", reportDate: "报告日期", EndDate: "报告期", reportEndDate: "报告期", last: "K 线末值", navChangePct: "净值变动幅度",
	managementFee: "管理费率", custodyFee: "托管费率", subscriptionFee: "认购费率", trackIndexName: "跟踪指数",
	disclosureDate: "披露日期", appointmentDate: "预约披露日", change_pct: "K 线涨跌幅", chg_ytd: "年初至今涨跌幅",
	NPParentCompanyOwners: "归母净利润", OperatingRevenue: "营业收入", NPParentCompanyYOY: "归母净利润同比增幅", GrossIncomeRatio: "毛利率", NetOperateCashFlow: "经营现金流净额",
	ROEWeighted: "加权净资产收益率", InventoryTRate: "存货周转率", ShortTermLoan: "短期借款", CashEquivalents: "现金及现金等价物",
	NetFinanceCashFlow: "筹资活动现金流净额", GoodsSaleServiceRenderCash: "销售商品及提供劳务收到的现金", FCFE: "股东自由现金流", NetOperateCashFlowTTM: "近十二个月经营现金流净额",
	InterestBearDebt: "有息负债", NetInvestCashFlow: "投资活动现金流净额", NetInvestCashFlowTTM: "近十二个月投资活动现金流净额",
	OperatingRevenueGrowRate: "营业收入同比增幅", TORGrowRate: "营业总收入同比增幅",
	chipAvgCost: "筹码平均成本", chipProfitRate: "获利筹码占比", BOLL_UPPER: "布林带上轨", BOLL_LOWER: "布林带下轨",
	BOLL_MID: "布林带中轨", volume_ratio: "量比", turnover_rate: "换手率", amount_亿元: "成交额",
	total_market_cap: "总市值", circulating_market_cap: "流通市值", volume: "成交量", amount: "成交额",
};
const percentages = new Set(["change_percent", "minute_pct", "chg_ytd", "dividend_ratio_ttm", "turnover_rate", "chipProfitRate",
	"change_pct", "managementFee", "custodyFee", "subscriptionFee", "NPParentCompanyYOY", "GrossIncomeRatio", "pledgeRatio",
	"OperatingRevenueGrowRate", "TORGrowRate", "ROEWeighted", "NPParentCompanyCutYOY"]);
const prices = new Set(["price", "prev_close", "open", "high", "low", "last", "close", "closePrice", "chipAvgCost",
	"high_52week", "low_52week", "dividend_ttm", "eps_ttm", "BOLL_UPPER", "BOLL_MID", "BOLL_LOWER"]);
const currencies: Record<string, string> = { CNY: "元", HKD: "港元", USD: "美元", JPY: "日元", KRW: "韩元" };
const amounts = new Set(["NetOperateCashFlow", "OperatingRevenue", "NPParentCompanyOwners", "GoodsSaleServiceRenderCash",
	"NetOperateCashFlowTTM", "NetFinanceCashFlow", "NetInvestCashFlow", "NetInvestCashFlowTTM", "InterestBearDebt", "FCFE",
	"ShortTermLoan", "CashEquivalents", "NPParentCompanyOwnersTTM", "OperatingRevenueTTM", "OperatingProfitTTM", "GrossProfitTTM"]);
const multiples = new Set(["pe", "pe_ratio", "pe_fwd", "pe_lyr", "pb_ratio", "PeTTM", "PbLF", "PsTTM"]);

function rounded(value: number) {
	const short = Number(value.toFixed(2));
	return short === 0 && value !== 0 ? String(value) : String(short);
}

export function formatField(row: EvidenceRow, field: string) {
	const raw = row.cells[field];
	const key = field.replace(/^(?:ma|boll|macd|kdj|rsi)\./, "").replace(/_Q$/, "");
	const ma = /^MA_(\d+)$/.exec(key);
	const flow = /^MainNetFlow(?:(\d+)D)?$/.exec(key);
	const flowLabel = flow?.[1] ? "近 " + flow[1] + " 日主力资金" : "当日主力资金";
	const change = /^chg_(\d+)d$/.exec(key);
	const ratio = row.holding && field === "ratio";
	const period = row.source.period === "week" ? "周" : row.source.period === "month" ? "月" : "日";
	const minuteLabel = row.source.period === "m1" && ({ last: "分钟末价格", low: "分钟最低价", high: "分钟最高价" } as Record<string, string>)[key];
	const label = minuteLabel || (ratio ? "持仓权重" : ma ? `${ma[1]} ${period}均线` : flow ? flowLabel + "净流入" :
		change ? `近 ${change[1]} 日涨跌幅` : key === "pe" && row.source.tool === "tunmeng_expectations" ? "机构预测市盈率" :
		(Object.hasOwn(fields, key) ? (field.endsWith("_Q") ? "单季" : "") + fields[key] : field));
	const currency = row.currency?.toUpperCase();
	const unit = currency ? Object.hasOwn(currencies, currency) ? currencies[currency] : currency : "";
	const numeric = /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw);
	const percent = numeric && (ratio || change || percentages.has(key));
	const money = numeric && (prices.has(key) || ma || flow || amounts.has(key));
	const units = percent ? "%" : money && currency ? " " + currency : "";
	let value = raw + (percent ? "%" : money && unit ? " " + unit : "");
	let inlineLabel = label;
	if (numeric) {
		const amount = Number(raw.replaceAll(",", ""));
		if (flow || amounts.has(key)) {
			const n = flow ? Math.abs(amount) : amount;
			if (flow) inlineLabel = flowLabel + (amount < 0 ? "净流出" : "净流入");
			value = unit && Math.abs(n) >= 1e8 ? `${rounded(n / 1e8)} 亿${unit}` :
				unit && Math.abs(n) >= 1e4 ? `${rounded(n / 1e4)} 万${unit}` : [n, unit].filter(Boolean).join(" ");
		} else if (ma || key.startsWith("BOLL_")) value = [rounded(amount), unit].filter(Boolean).join(" ");
		else if (key === "InventoryTRate") value = rounded(amount) + " 次";
		else if (percent) value = rounded(amount) + "%";
		else if (multiples.has(key)) value = rounded(amount) + " 倍";
		else if (key === "amount_亿元") value = raw + " 亿元";
	} else if (field === "成立条件") {
		value = raw.replace(/\s*[（(]A\d+(?:[、,–—-]A?\d+)*[）)]/g, "");
	} else if (field === "合理价值区间") {
		// Keep the published bounds verbatim. The midpoint stays in the full reference.
		value = raw.replace(/\s*[（(]中枢[^）)]*[）)]\s*$/, "");
		if (unit && !/元|币|港幣|CNY|HKD|USD|JPY|KRW/i.test(value)) value += " " + unit;
	}
	const formatted = escapeText(field === "触发条件" ? value.replaceAll(">=", "≥").replaceAll("<=", "≤")
		.replace(/<(?=\s*\d)/g, "小于").replace(/>(?=\s*\d)/g, "大于") : value);
	return {
		label, units,
		inline: flow && numeric && raw.startsWith("-") ? "-" + formatted : formatted,
		metric: escapeText(inlineLabel) + " " + formatted,
	};
}
