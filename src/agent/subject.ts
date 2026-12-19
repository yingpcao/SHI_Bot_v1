import type { ConsultRequest } from "./extension.ts";
import { extractSymbols, type createMarketReader } from "./market/reader.ts";
import { isAShareStock, normalizeCode } from "./market/tools.ts";
import { parseTable } from "./market/table.ts";
import type { Plan } from "./routes.ts";
import { entryQuestion } from "./entry-intent.ts";

type Reader = ReturnType<typeof createMarketReader>;
export const subjectTool = "tunmeng_resolve_subject";
const distinct = (items: string[]) => [...new Set(items)];
export const equity = (code: string) => isAShareStock(code) || /^(hk\d{5}|us[A-Z])/.test(code);
const codePattern = /(?:\d{6}\.(?:sh|sz|bj)|\d{5}\.hk|(?:sh|sz|bj)\d{6}|hk\d{5}|us\.?[a-z][a-z0-9.-]{0,14})/gi;
const marketNames = { hs: "A 股", hk: "港股", us: "美股" } as const;
type Market = keyof typeof marketNames;
const marketOf = (code: string): Market => isAShareStock(code) ? "hs" : code.startsWith("hk") ? "hk" : "us";
const marketLabel = (text: string): Market | undefined => {
	const markets = distinct([...text.matchAll(/A股|港股|H股|美股/gi)].map(([name]) =>
		/^A/i.test(name) ? "hs" : name === "美股" ? "us" : "hk"));
	return markets.length === 1 ? markets[0] as Market : undefined;
};
const marketOnly = /^(?:那|看|选择|选|换成|换到|切到|改看)*(?:A股|港股|H股|美股)(?:的)?(?:呢|吧)?[。？?！!]*$/i;
const referent = /^(?:它|他|她|这家|这只|该股|该公司|查看上次|和|与|跟)/;
export const isMarketOnly = (text: string) => marketOnly.test(text.replace(/\s/g, ""));

export function displayCode(code: string) {
	return code.startsWith("us") ? code.slice(2) : code.slice(2) + "." + code.slice(0, 2).toUpperCase();
}

// A reply such as “港股呢” can reuse the preceding question, with the new
// market made explicit. Historical evidence is still scoped by the new binding.
export function marketFollowup(request: ConsultRequest): ConsultRequest {
	if (request.intake || !request.prior || conflictingHistory(request.prior)) return request;
	const text = request.text.replace(/\s/g, "");
	const combined = /^(?:那)?(?:这家公司|该公司|这只股票|它|该股)(?:的)?(.{2,28}?)[，,。？?！!]+((?:那|看|换成|改看)?(?:港股|H股|A股|美股)(?:呢|吧)?[？?。！!]*)$/i.exec(text);
	if (!combined && !isMarketOnly(text)) return request;
	if (combined && !/^(?:(?:主要)?(?:是)?做(?:什么|啥)(?:的)?|主营(?:业务)?(?:是什么)?|主要业务(?:是什么)?|主要产品(?:是什么)?)$/.test(combined[1])) return request;
	const market = marketLabel(combined?.[2] ?? text)!;
	const previous = request.prior;
	const priorQuestion = previous.pendingSubject || previous.user;
	const priorIntent = subjectIntent({ text: priorQuestion, scope: request.scope });
	const name = previous.subjectName || priorIntent.names[0];
	if (!name || priorIntent.names.length > 1 || priorIntent.compare || previous.codes.length > 1) return request;
	if (combined) return { ...request, text: marketNames[market] + name + combined[1] + "？" };
	const question = priorQuestion.replace(codePattern, "").replace(/A\s*股|港股|H\s*股|美股/gi, "").trim();
	const nameAt = question.indexOf(name);
	const rest = nameAt === 0 ? question.slice(name.length) : nameAt > 0 ? "，" + question.replace(name, "该股") :
		question.replace(/^(?:这家公司|该公司|这只股票|这只|该股|它|他|她)(?:的)?/, "");
	return { ...request, text: marketNames[market] + name + (rest && !isMarketOnly(priorQuestion) ? rest : "如何？") };
}

// A question about a previous lookup is not a new market-data query. Explain
// only the observable result, including older turns without a reason code.
export function lookupExplanation(request: ConsultRequest) {
	const text = request.text.replace(/\s/g, "");
	if (request.intake || request.attachments?.length || request.images?.length || /股价|涨跌|下跌|上涨|买|卖|主营|业务/.test(text) ||
		!/^(?:请问|那)?(?:为什么|为何|为啥|怎么|解释一下)/.test(text)) return;
	const lookup = /未能|不能|无法|没法|没有|没能|需要|要我/.test(text) &&
		/核对|核定|确认|区分|提供|补充|识别|查到/.test(text) && /名称|股票|市场|代码|标的/.test(text);
	if (!lookup && !/默认.{0,4}A股/i.test(text)) return;
	const prior = request.prior;
	const last = prior?.answer ?? "";
	if (/证券查询服务|查询失败/.test(last)) return "上轮证券查询服务暂时不可用，没能拿到候选结果。可以用带市场的证券代码继续。";
	if (/^没有找到/.test(last)) return "上轮用提供的名称查过证券目录，未找到匹配项。请核对简称或提供证券代码。";
	if (/^匹配到 /.test(last)) return "上轮查到了多个符合条件的标的。" + last;
	if (/代码与指定市场不一致/.test(last)) return "上轮代码所属的市场与文字指定的市场有冲突，需要确认以哪一个为准。";
	const notice = last.match(/默认按 A 股 [^。\n]+。同名标的还有 [^。\n]+。/);
	if (notice) return "未指定市场且完全同名的股票中只有一只 A 股时，系统优先查询 A 股。" + notice[0] + "也可以直接说「港股呢？」。";
	if (prior && /^本轮未能唯一核对/.test(last)) {
		const intent = subjectIntent({ text: prior.pendingSubject || prior.user, scope: request.scope });
		if (intent.names.length === 1 && !intent.compare)
			return "上轮没有记录是查询失败，还是有多个候选。原问题里的简称是「" + intent.names[0] +
				"」。回复「A 股」或「港股」就能按指定市场重新核对。";
	}
	return "仅凭上轮记录无法确定当时的具体原因。简称可能对应多个市场，也可能是查询未成功。跨市场完全同名且只有一只 A 股时，默认按 A 股查询。";
}
const prefix = /^(?:那就|那|再|请问|请|麻烦|帮我|帮忙|给我|你觉得|你认为|我想问|我想了解|我想看看|我想买|可以入手|可以买入|能否买入|想买入|想买|现在|今天|今日|最近|近期|解读|分析|看看|看下|看一下|看(?!好)|说说|聊聊|查查|查询|查一下|比较|对比|改看|换成|换到|换回|切换到|切回|回到|一下|的|这只股票|股票|关于|A股|港股|美股)+/i;
const stop = /(?:现在|目前|近期|今天|今日|最近|上周|(?<=..)(?:的|是|有什么|跌得|涨得|还[能可值]|该不该|能买|比怎么样|会不会|能涨|还要|能涨到)|如何|怎么样|怎样|怎么看|为什么|为何|为啥|能否|能不能|可不可以|可以买|能买吗|值得|适合|要不要|该不该|贵不贵|跌了|涨了|主要|主营|属于|是不是|算不算|算|现价|股价|走势|行情|报价|估值|业绩|呢|哪个好|哪只|谁更|相比|比较|对比|这只|这家|[，,。？！?!（(、])/;
const generic = /^(?:它|他|她|这|该|本|受本次|受这次|受此次|那|公司|有什么|有何|可以|还能|要不|要不要|应该|请教|目前|我们|你|我|怎么|如果|假如|要是|什么|哪个|为什么|为何|为啥|是否|能否|上次|上轮|前面|之前|继续|再看|持有|成本|仓位|解释|查看|展开|补充|取消|复核|对比|比较|复盘|考虑|想要|已经|只有|只想|只看|只查|只问|昨天|明天|去年|今年|年报|季报|现金流|净利润|投资|风险|收益|逻辑|事件|火灾|事故|概率|板块|行业|概念|大盘|指数|市场|行情|业绩|盈利|持仓|买入|卖出|低开|高开|先跌|先涨|反弹|涨跌|上证|深证|沪深|中证|创业板指|科创板|价格|股息|分红|市盈率|市净率|毛利|多少钱|还有|还有什么|这次|换个|换一|核定|参考)/;

function nameHint(text: string, bare: boolean) {
	if (entryQuestion(text, true)) return;
	const cleaned = text.replace(/^[，,。]+/, "").replace(/^(?:H股)+/i, "").replace(prefix, "")
		.replace(/^(?:为什么|为何|为啥|怎么回事|我问的是|我说的是|请问一下)+/, "").replace(prefix, "");
	if (/^(?:(?:和|与|跟|比)(?:上次|上轮|之前|上一轮)|跑输|跑赢|没跑赢|没有跑赢)/.test(cleaned)) return;
	if (/^(?:(?:会|又|突然|一直|连续|还|在)*(?:涨|跌|回调|上涨|下跌|大涨|大跌|暴涨|暴跌|跳水)|还不能|不建议|需要|未能|不能|没有|没能|无法|没法|默认|要我|短线|后市|最近|还值得)/.test(cleaned)) return;
	const part = cleaned.split(/(?:当前|最新)(?=的?(?:价格|股价|报价|行情|价))|(?<=..)(?:多少钱|价格|怎么|突然|会(?=涨|跌|上|下)|可以入手|能入手|调整后|调整之后|下跌|上涨|大跌|大涨|暴跌|暴涨|回调|跳水|跌停|涨停|跌幅|涨幅|[涨跌](?=[到的得这那什？?]|$))/)[0]
		.split(stop)[0].replace(/(?:A股|港股|H股|美股|吗|吧)$/i, "");
	if (/ETF|指数|可转债|基金|板块|概念|债券/i.test(part)) return;
	if (generic.test(part) || !/^[*A-Za-z\d\p{Script=Han}]{2,10}$/u.test(part) || !/\p{Script=Han}/u.test(part)) return;
	if (!bare && part === cleaned && !/(股份|科技|电工|银行|智能|集团|能源|电子|证券|汽车|药业|电气|电力|材料|激光)$/.test(part) && cleaned === text) return;
	return part;
}

// Inverted questions can put a name after the entire predicate. Never turn
// a benchmark, pronoun, or an ordinary second question into a search keyword.
function trailingName(text: string) {
	const match = /(?:我问的是|我说的是|说的是|指的是|(?:跌|涨|下跌|上涨|回调)的(?:是)?|[，,。？?！!])([*A-Za-z\d\p{Script=Han}]{2,10})[？?。！!]*$/u.exec(text);
	if (!match || !/涨|跌|报价|股价|现价|行情|我问的是|指的是/.test(text)) return;
	const name = match[1];
	if (/今天|今日|最新|明天|当前|涨|跌|原因|行情|情况|怎么|什么|为何|是否|了吗|股价|买|卖|行业|板块|主力|题材|走势|操作|金额|多少|资金/.test(name)) return;
	return nameHint(name, true);
}

// Only use name hints as search keys. They never authorize a market read themselves.
export function subjectIntent(request: ConsultRequest) {
	const text = (request.intake?.subject ?? request.text).replace(/\s+/g, "").replace(/^\/consult/i, "");
	const supplied = extractSymbols(request.intake?.subject ?? request.text).filter(equity);
	const raw = text.replace(codePattern, "，");
	const bare = [...raw.matchAll(/(?<![.\d])\d{6}(?![\d.万亿元股])/g)].map(m => m[0]);
	const against = /^(?:它|这家公司|该股)?(?:和|跟|与|比)(?!上次|上轮|之前|上一轮|较)/.test(text) && /相比|比较|对比|比呢|比怎么样|哪个好|谁更|区别|差异|不同/.test(text);
	const compare = against || /相比|对比|比较|谁更|哪只|哪个好|二选一|比怎么样|比呢|[和与跟、].{2,14}(?:区别|差异|不同)/.test(text) && !/上次|上轮|之前|上一轮/.test(text);
	const body = raw.replace(/^.*[，。！？,!?](?=请分析|帮忙分析|再看|换成|改看|切回)/, "")
		.replace(against ? /^(?:它|这家公司|该股)?(?:和|跟|与|比)/ : /^(?:请)?(?:比较|对比)/, "");
	const parts = compare ? body.replace(/(?:相比|对比|比较)(?:一下)?[呢？?。]*$/, "").split(/和|跟|与|、|对比|相比/).slice(0, 2) : [body];
	const names = distinct(parts.flatMap(s => {
		const hint = nameHint(s, !!request.intake || compare || !!request.prior && s.length <= 5) ?? (!compare ? trailingName(s) : undefined);
		return hint ? [hint] : [];
	}));
	const explicit = !!(supplied.length || bare.length || names.length || request.intake || extractSymbols(request.text).some(code => !/(?:^|_)pt/.test(code)));
	const prior = request.prior?.codes ?? [];
	const market = marketLabel(text);
	const carry = !explicit && prior.length === 1 && (!market || marketOf(prior[0]) === market) && /^(?:它|他|她|这家|这条|公司|火灾|事故|要不要|可以|应该|该公司|该股|这只|上次|上轮|上一轮|查看|再|继续|那|为什么|为啥|为何|怎么|如果|假如|要是|你认为|你觉得|和上次|与上次|跟上次|我|还有|今天|近期|最近|明天|年报|概率|主营|主要|现在|能买|买入|卖|成本|仓位|持有|补充|股价|涨跌|估值|市盈率|现金流|行业|板块|基本面|风险|多少钱|有什么|什么情况|具体|算不算|属于|是否|能否|净利|分红|解读|请问)/.test(text);
	const movement = !explicit && !market && /^(?:今日|当前|最新|下跌|上涨|[跌涨]的原因)/.test(text);
	const inherited = (against || carry || movement || !explicit && !market && entryQuestion(text, true)) && prior.length === 1 ? prior : [];
	return { text, supplied, bare, names, explicit, compare, inherited, market };
}
type Intent = ReturnType<typeof subjectIntent>;
export type Binding = { codes: string[]; names: string[]; source: "code" | "search" | "prior" | "comparison" | "open"; clarify?: string; notice?: string };

export function pendingFollowup(request: ConsultRequest, intent: Intent) {
	const prior = request.prior;
	if (!prior || prior.codes.length || intent.explicit || !referent.test(intent.text)) return;
	const legacy = /^本轮未能唯一核对股票名称和交易市场/.test(prior.answer);
	return prior.pendingSubject || (legacy ? prior.user : undefined);
}

function matches(reader: Reader, key: string, numeric: boolean, intent: Intent) {
	const hits = new Map<string, string>();
	for (const item of reader.evidence) {
		if (!item.usable || item.tool !== "tunmeng_market_search" || item.keyword !== key) continue;
		for (const row of parseTable(item.text)) {
			if (!row.name || !row.code || row.sectorCategory || /[<>@\r\n|]/.test(row.name)) continue;
			let code: string;
			try { code = normalizeCode(row.code); } catch { continue; }
			if (!equity(code) && !numeric) continue;
			if (numeric ? code.slice(2) !== key : !row.name.includes(key)) continue;
			if (intent.market && !intent.compare && marketOf(code) !== intent.market) continue;
			hits.set(code, row.name);
		}
	}
	const exact = [...hits].filter(([, name]) => name === key);
	const choices = exact.length ? exact : [...hits];
	const specified = choices.filter(([code]) => intent.supplied.includes(code));
	return specified.length ? specified : choices;
}

export async function resolveSubject(intent: Intent, reader: Reader, signal?: AbortSignal): Promise<Binding> {
	const { names, bare, inherited, supplied, compare } = intent;
	const keys = distinct([...names, ...bare]);
	const unclear: Binding = { codes: [], names: [], source: "search",
		clarify: "本轮未能唯一核对股票名称和交易市场，请提供带市场的证券代码好吗？" };
	if (intent.market && !compare && supplied.some(code => marketOf(code) !== intent.market))
		return { ...unclear, clarify: "证券代码与指定市场不一致。请确认要查询哪个市场的代码？" };
	if (keys.length > 6) return unclear;
	const results = await Promise.all(keys.map(async key => {
		const numeric = bare.includes(key);
		if (!matches(reader, key, numeric, intent).length)
			await reader.read("tunmeng_market_search", { keyword: key }, signal);
		return matches(reader, key, numeric, intent);
	}));
	let notice: string | undefined;
	const listings = (rows: [string, string][]) => rows.slice(0, 6)
		.map(([code, name]) => marketNames[marketOf(code)] + " " + name + "（" + displayCode(code) + "）").join("、");
	// Only use the A-share default for the exact same name across markets.
	if (!intent.market && !supplied.length && !compare && keys.length === 1 && names.length === 1 && results[0].length > 1) {
		const options = results[0];
		const ashare = options.filter(([code]) => isAShareStock(code));
		if (ashare.length === 1 && options.every(([, name]) => name === names[0])) {
			notice = "默认按 " + listings(ashare) + " 回答。同名标的还有 " + listings(options.filter(([code]) => !isAShareStock(code))) + "。";
			results[0] = ashare;
		}
	}
	const ambiguous = results.find(rows => rows.length > 1);
	if (ambiguous) return { ...unclear, clarify: "匹配到 " + listings(ambiguous) + "。你想查询哪一个？" };
	const missing = results.findIndex(rows => !rows.length);
	if (missing >= 0) {
		const key = keys[missing];
		const read = reader.evidence.findLast(item => item.tool === "tunmeng_market_search" && item.keyword === key);
		if (read?.issue && read.issue.code !== "READ_EMPTY")
			return { ...unclear, clarify: "证券查询服务暂时无法查询「" + key + "」，可以稍后再试或提供带市场的证券代码。" };
		return { ...unclear, clarify: "没有找到与「" + key + "」匹配的" + (intent.market ? marketNames[intent.market] : "") + "股票。请核对简称或证券代码。" };
	}
	const found = results.flat();
	const codes = distinct([...inherited, ...supplied, ...found.map(([code]) => code)]);
	if (!compare && ((keys.length && codes.length > 1 && supplied.length <= 1) ||
		(supplied.length && found.some(([code]) => !supplied.includes(code))))) return unclear;
	return { codes, names: found.map(([, name]) => name),
		source: compare && codes.length > 1 ? "comparison" : keys.length ? "search" : supplied.length ? "code" : inherited.length ? "prior" : "open", notice };
}

export function aligns(binding: Binding, plan: Plan) {
	if (binding.clarify) return false;
	if (!binding.codes.length) return true;
	const all = [...plan.codes, ...plan.benchmarks ?? []];
	if (!plan.codes.length || !plan.codes.includes(binding.codes[0]) || binding.codes.some(code => !all.includes(code))) return false;
	return plan.codes.every(c => binding.codes.includes(c)) &&
		!(plan.benchmarks ?? []).some(c => equity(c) && !binding.codes.includes(c));
}

function headlineName(answer: string) {
	const plain = answer.replaceAll("**", "");
	return plain.match(/^###\s+([\p{Script=Han}A-Za-z*]{2,10}?)(?=｜|（[A港]股)/u)?.[1] ??
		plain.match(/^(?:是的，)?([\p{Script=Han}A-Za-z*]{2,10}?)(?= (?:sh|sz|bj)\d{6}|列在|列入|的主营业务)/u)?.[1];
}

// Previously delivered sessions can predate subject binding. Quarantine a visibly
// conflicting name/code pair before either history replay or follow-up inheritance.
export function conflictingHistory(prior: ConsultRequest["prior"]) {
	if (prior?.codes.length !== 1) return false;
	const before = subjectIntent({ text: prior.user, scope: "" });
	if (before.compare) return false;
	if (before.supplied.length === 1 && before.supplied[0] !== prior.codes[0]) return true;
	if (before.bare.length === 1 && !prior.codes[0].endsWith(before.bare[0])) return true;
	const name = headlineName(prior.answer);
	return !!name && before.names.length === 1 && !name.includes(before.names[0]) && !before.names[0].includes(name);
}

export function conflictsWithPrior(text: string, binding: Binding, request: ConsultRequest, market: Reader) {
	if (!request.prior || !binding.codes.length) return false;
	const stale = request.prior.codes.filter(c => !binding.codes.includes(c));
	if (!stale.length) return false;
	const names = market.evidence.filter(e => e.tool === "tunmeng_market_search" && e.usable)
		.flatMap(e => parseTable(e.text)).filter(r => stale.includes(r.code)).map(r => r.name);
	const previous = request.prior;
	const headline = headlineName(previous.answer);
	if (headline) names.push(headline);
	if (previous.codes.length === 1) names.push(...subjectIntent({ text: previous.user, scope: request.scope }).names);
	return stale.some(c => text.includes(c)) || names.some(n => n && n.length >= 2 &&
		!binding.names.some(name => name.includes(n)) && text.includes(n));
}
