import type { createMarketReader } from "./market/reader.ts";
import { parseTable } from "./market/table.ts";
import { isAShareStock, normalizeCode } from "./market/tools.ts";
import { lookup, type EvidenceRow, type Fact, type VerifiedReply } from "./structured-reply.ts";
import { asksTrade, type Plan } from "./routes.ts";
import { escapeText } from "./reply/format.ts";
import { displayCode } from "./subject.ts";

export const sectorTool = "tunmeng_sector_profile";

const asksHeat = /(?:板块|行业|题材|概念).{0,12}(?:热|行情|涨跌|强弱|表现|活跃|怎么样|如何|放量)/;
const asksBusiness = /主要做什么|主要是做什么|主营(?:业务)?|做什么的|做啥的|主要业务|主要产品/;

export function sectorIntent(question: string, previous = "") {
	const q = question.replace(/\s/g, "");
	const business = asksBusiness.test(q);
	const industry = /属于什么行业|属于哪个行业|所属行业|什么板块|哪个板块|所属板块|所在行业/.test(q);
	const concept = q.match(/(?:算不算|是不是|属于|算是|算|是|它的|该股的)(?:不是)?([\p{Script=Han}A-Za-z\d-]{2,14}?)(?:概念|题材)(?:股|板块)?/u)?.[1];
	const carryHeat = !!concept && /(?:题材|概念).{0,10}(?:热|活跃|行情|表现)/.test(previous) && !/只问|只查|不用看/.test(q);
	const heat = asksHeat.test(q) || carryHeat;
	const unspecified = !concept && /(?:题材|概念).{0,10}(?:热|活跃|行情|表现)/.test(q);
	if (!business && !heat && !industry && !concept) return;
	// Compound, historical and action questions still go through the model.
	const simple = !asksTrade(q) && !/比较|对比|相比|为什么|为何|复盘|先跌|先涨|营收|利润|占比|收入|业绩|风险|订单|资金|影响|逻辑|预测|未来|明天|上周|今年|去年|历史|截至|昨天|前天|上月|趋势|哪只|龙头|同行|最近|详细|深入|股价|报价|现价|\d{4}[-年]|\d+[日天周月]/.test(q);
	return { business, industry, heat, concept, simple, unspecified };
}

type Intent = NonNullable<ReturnType<typeof sectorIntent>>;
type Reader = ReturnType<typeof createMarketReader>;
type Rows = Map<string, EvidenceRow>;

export function supportsProfile(code: string, intent: Intent) {
	return isAShareStock(code) || /^hk\d{5}$/.test(code) && !intent.heat && !intent.concept && (intent.business || intent.industry);
}

// Extract whole product and application sentences from the same profile.
function businessFact(profile: EvidenceRow | undefined, plan: Plan, date: string) {
	if (!profile?.code || !profile.source.codes.includes(profile.code)) return;
	for (const field of ["business", "introduction"]) {
		const value = profile.cells[field];
		if (!value) continue;
		const parts = value.split(/[。\n]/);
		const sentence = parts.find(s => /主营业务(?:是|为|包括)|主要(?:提供|从事|经营|研制|生产)/.test(s) &&
			!/一般经营|许可经营|经营范围|依法须/.test(s)) ?? (field === "business" && !/一般经营|许可经营|经营范围|依法须/.test(value) ? parts[0] : "");
		const excerpt = sentence.replace(/^.*?(?:主营业务(?:是|为|包括)|主要(?=提供|从事|经营|研制|生产))/, "")
			.replace(/的中国公司$/, "").trim();
		if (!excerpt || excerpt.length > 150) continue;
		const concise = [excerpt];
		if (field === "business" && excerpt.length <= 52) {
			for (const topic of [/产品.{0,8}(?:包括|分为|涵盖)/, /应用于|用于|应用领域/]) {
				const line = parts.find(s => s !== sentence && topic.test(s) && !/许可|经营范围|经营项目|依法|荣誉/.test(s));
				if (!line || concise.includes(line) || concise.join("。").length + line.length > 145) continue;
				concise.push(line);
			}
		}
		const row = { ...profile, cells: { ...profile.cells, [field]: concise.join("。") } };
		const f = lookup({ row: row.id, field }, new Map([[row.id, row]]), plan, date);
		if (typeof f !== "string") return f;
	}
}

// Carry only the business axis of a bare comparison. A valuation or trade question
// must not be silently answered with a profile table.
export function businessComparison(question: string, previous: string) {
	const q = question.replace(/\s/g, "");
	if (asksTrade(q) || /盈利|利润|财务|估值|收益|风险|股价|走势|收入|成长|增速|竞争|前景|优势|占比|题材|概念|热度|行情|资金|客户|订单|下游|毛利|营收|哪[只个家]|谁|历史|截至|去年|今年|未来|详细|深入/.test(q)) return false;
	return asksBusiness.test(q) || asksBusiness.test(previous) &&
		/^(?:它|该股|这家公司)?(?:和|跟|与).{2,18}(?:相比|比较|对比|比)(?:一下|呢|如何)?[？?。]*$/.test(q);
}

export async function compareBusinesses(plan: Plan, reader: Reader, rows: Rows, date: string, signal: AbortSignal): Promise<VerifiedReply> {
	const result: VerifiedReply = { facts: [], analysis: [], gaps: [], issues: [] };
	await reader.read("tunmeng_fundamentals", { view: "profile", codes: plan.codes }, signal);
	const facts: Fact[] = [];
	const table = ["| 公司 | 所属行业 | 主营业务 |", "| --- | --- | --- |"];
	for (const code of plan.codes) {
		const profile = [...rows.values()].find(r => r.code === code && r.source.tool === "tunmeng_fundamentals" &&
			r.source.view === "profile" && r.source.codes.includes(code));
		const cell = (field: string) => {
			const f = profile && lookup({ row: profile.id, field }, rows, plan, date);
			if (f && typeof f !== "string") { facts.push(f); return f; }
		};
		const business = businessFact(profile, plan, date), industry = cell("industry");
		if (business) facts.push(business);
		const name = business?.name ?? industry?.name ?? code;
		if (!business || !industry) result.gaps.push(name + "的公司简况不完整，暂时只能对照已核实部分。");
		table.push("| " + name + " | " + (industry?.inline ?? "待核实") + " | " +
			(business?.inline.replace(/[。；]+$/, "") ?? "待核实") + " |");
	}
	if (facts.length) result.analysis.push({ section: "结论", text: table.join("\n"), facts, displayed: facts.map(f => f.key), order: 0 });
	return result;
}

async function directory(reader: Reader, keyword: string, type: "industry" | "concept" | "index", signal?: AbortSignal) {
	const result = await reader.read("tunmeng_market_search", { keyword, types: [type === "index" ? "index" : "sector"] }, signal);
	if (result.isError) return;
	const matches = result.content.flatMap(part => part.type === "text" ? parseTable(part.text) : [])
		.filter(r => r.name === keyword && (type === "index" ? r.code === "sh000300" :
			/^pt[a-z0-9]+$/i.test(r.code) && (type === "industry" ? /^申万[一二三]级行业/.test(r.sectorCategory) :
				/概念/.test(r.sectorCategory) && /^[\p{Script=Han}A-Za-z\d]{2,30}$/u.test(r.sectorCategory))));
	if (matches.length === 1) return { code: normalizeCode(matches[0].code), category: matches[0].sectorCategory?.replace(/清单$/, "") };
}

// Derive only a positive relationship from a matching single-sector constituent query.
// A missing row may be a truncated list. Never infer non-membership or business exposure.
function member(rows: Rows, code: string, sector: string, category: string, concept: string, date: string): Fact | undefined {
	const hit = [...rows.values()].find(r => r.source.tool === "tunmeng_sector_chain" && r.source.view === "constituent" &&
		r.source.codes.length === 1 && r.source.codes[0] === sector && r.code === code && (!r.date || r.date === date));
	if (!hit || !/^[\p{L}\d*·（）() -]{1,35}$/u.test(hit.cells.name ?? "")) return;
	const name = escapeText(hit.cells.name);
	const relation = name + "（" + code + "）列入" + category + "「" + concept + "」（" + sector + "）成分名单";
	return { key: hit.id + ".membership", label: "概念成分", code, name, field: "membership", source: "行业资料",
		time: date, metric: relation, inline: concept, text: relation + "（查询于 " + date + "）" };
}

export async function sectorProfile(intent: Intent, plan: Plan, reader: Reader, rows: Rows, date: string, signal?: AbortSignal) {
	const code = plan.codes[0];
	if (plan.time !== "current" || plan.codes.length !== 1 || !supportsProfile(code, intent)) return;
	const reply: VerifiedReply = { analysis: [], gaps: [], facts: [], issues: [] };
	const add = (text: string, data: (Fact | undefined)[]) => {
		const facts = data.filter((f): f is Fact => !!f);
		reply.analysis.push({ section: "结论", text, facts, displayed: facts.map(f => f.key), order: reply.analysis.length });
	};
	const fact = (row: EvidenceRow | undefined, field: string) => {
		if (!row) return;
		const f = lookup({ row: row.id, field }, rows, plan, date);
		return typeof f === "string" ? undefined : f;
	};
	const gap = (reason: string) => reply.gaps.push(reason);
	const { concept, heat, business, industry } = intent;
	const useProfile = business || heat && !concept || industry;
	const [sector, benchmark] = await Promise.all([
		concept ? directory(reader, concept, "concept", signal) : undefined,
		heat ? directory(reader, "沪深300", "index", signal) : undefined,
		useProfile ? reader.read("tunmeng_fundamentals", { view: "profile", codes: [code] }, signal) : undefined,
	]);
	const profile = [...rows.values()].find(r => r.code === code && r.source.tool === "tunmeng_fundamentals" &&
		r.source.view === "profile" && r.source.codes.includes(code));
	const company = businessFact(profile, plan, date), classification = fact(profile, "industry");
	let name = company?.name ?? classification?.name ?? code;
	const keyword = concept ?? profile?.cells.industry;
	const quoteCodes = (target: string) => [code, target, ...benchmark ? [benchmark.code] : []];
	const [group] = await Promise.all([
		concept ? sector : heat && classification && keyword && /^[\p{L}\d&·（）() -]{2,38}$/u.test(keyword) ? directory(reader, keyword, "industry", signal) : undefined,
		sector ? reader.read("tunmeng_sector_chain", { view: "constituent", codes: [sector.code] }, signal) : undefined,
		sector && heat ? reader.read("tunmeng_market_quotes", { codes: quoteCodes(sector.code) }, signal) : undefined,
	]);
	if (concept) {
		const hit = sector && member(rows, code, sector.code, sector.category, concept, date);
		if (hit?.name) name = hit.name;
		if (hit) add("是的，**" + hit.name + "**列在**" + concept +
			"**概念股名单中。仅凭这一分类无法判断相关业务的收入占比。", [hit]);
		else gap("尚不能确认" + name + "是否属于" + concept + "概念，本次未取得能核对该股票的成分记录。");
		if (!hit && !useProfile) return reply;
	}
	if (useProfile) {
		if (business && !company) gap("未取得可核实的主营业务介绍。");
		if (!classification && (industry || heat && !concept)) gap("未核定所属行业。");
		if (business && company || classification) {
			const listing = code.startsWith("hk") ? "（" + displayCode(code) + "）" : "";
			add("**" + name + listing + "**" + (business && company ? "的主营业务是" + company.inline.replace(/[。；]+$/, "") + "。" : "") +
				(classification ? "所属行业为**" + classification.inline + "**。" : ""), [business ? company : undefined, classification]);
		}
	}
	if (!heat) return reply;
	if (intent.unspecified) add("具体题材尚未指定，行业表现不能说明题材是否升温。", []);
	if (concept && !reply.analysis.some(p => p.facts.some(f => f.field === "membership"))) return reply;
	if (!group) {
		gap("所属板块未能唯一匹配，暂时无法判断热度。");
		return reply;
	}
	const codes = quoteCodes(group.code);
	plan.benchmarks = [...new Set([...plan.benchmarks ?? [], ...codes.slice(1)])];
	if (!concept) await reader.read("tunmeng_market_quotes", { codes }, signal);
	const quote = (id?: string) => id && [...rows.values()].find(r => r.code === id && r.source.tool === "tunmeng_market_quotes" &&
		r.date && r.date <= date && codes.every(c => r.source.codes.includes(c)));
	const groupRow = quote(group.code);
	if (!groupRow || groupRow.cells.name !== keyword || codes.some(c => {
		const r = quote(c);
		return r && r.date !== groupRow.date;
	})) {
		gap("没有取得可核对的板块行情，暂时无法判断热度。");
		return reply;
	}
	const same = (id?: string) => {
		const row = quote(id);
		return row && row.date === groupRow.date ? row : undefined;
	};
	const metric = (row: EvidenceRow | undefined, key: string) => {
		const f = fact(row, key);
		if (!f || !/^[+-]?\d+(?:\.\d+)?$/.test(row!.cells[key])) return;
		return { f, n: Number(row!.cells[key]) };
	};
	const daily = metric(groupRow, "change_percent"), five = metric(groupRow, "chg_5d");
	const ratio = metric(groupRow, "volume_ratio");
	const base = same(benchmark?.code), stock = same(code);
	const baseDay = metric(base, "change_percent"), baseFive = metric(base, "chg_5d");
	const ownDay = metric(stock, "change_percent"), ownFive = metric(stock, "chg_5d");
	const compare = (a: number, b: number, label: string) => a === b ? "与" + label + "持平" :
		(a > b ? "跑赢" : "跑输") + label + " " + Number(Math.abs(a - b).toFixed(2)) + " 个百分点";
	if (daily && five) {
		const active = ratio && ratio.n > 0;
		const trend = baseDay && baseFive ? "当日" + compare(daily.n, baseDay.n, "大盘") + "，近五日" + compare(five.n, baseFive.n, "大盘") : "";
		const heatText = active ? ratio.n > 1 ? "成交较平常活跃" : ratio.n < 1 ? "成交未见放量" : "成交与平常相当" : "";
		add("**" + (concept ? concept + "题材热度" : "行业热度") + "**　" + [heatText, trend].filter(Boolean).join("，") + (trend || heatText ? "。" : "") +
			groupRow.date + " 报价快照显示，" + keyword + "当日 " + daily.f.inline + "，近五日 " + five.f.inline +
			(active ? "，量比 " + ratio.f.inline : "") + "。" +
			(baseDay && baseFive ? "沪深300 同期分别为 " + baseDay.f.inline + "、" + baseFive.f.inline + "。" : ""),
			[daily.f, five.f, active ? ratio.f : undefined, baseDay?.f, baseFive?.f]);
		if (!active) gap("缺少板块量比，无法判断成交是否活跃。");
		if (!baseDay || !baseFive) gap("缺少同日沪深300数据，未判断相对大盘的强弱。");
		if (ownDay && ownFive) add("**个股表现**　" + name + "当日 " + ownDay.f.inline + "，" +
			compare(ownDay.n, daily.n, "板块") + "。近五日 " + ownFive.f.inline + "，" + compare(ownFive.n, five.n, "板块") + "。",
			[ownDay.f, ownFive.f, daily.f, five.f]);
		else gap("缺少与板块同日的个股行情，未判断个股相对强弱。");
	} else gap("缺少板块当日或近五日涨跌数据，暂时无法判断板块热度。");
	return reply;
}
