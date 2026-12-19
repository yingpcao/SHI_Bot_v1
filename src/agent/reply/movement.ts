import { movementKind, venue, type Plan } from "../routes.ts";
import { recentBars } from "../movement.ts";
import { lookup, verifyReply, type EvidenceRow, type Fact, type Reply, type VerifiedReply } from "../structured-reply.ts";

const round = (n: number) => Number(n.toFixed(2));
const direction = (pct: number) => pct === 0 ? "持平" : (pct < 0 ? "下跌 " : "上涨 ") + Math.abs(pct) + "%";
const topics = /业绩预告|业绩快报|年度报告|季度报告|半年度报告|减持|增持|股份回购|限售股解禁|解除限售|重大合同|中标|停产|复产|立案调查|重大诉讼|除权除息/;
function measure(row: EvidenceRow | undefined, key: string) {
	const raw = row?.cells[key];
	if (!raw || !/^[+-]?\d+(\.\d+)?%?$/.test(raw)) return;
	const n = Number.parseFloat(raw);
	if (Number.isFinite(n)) return round(n);
}

// Generate only from the bound instrument and the comparison tool's aligned
// rows. Never substitute two date-only quotes for a same-minute observation.
export function movementSummary(plan: Plan, rows: Map<string, EvidenceRow>, date: string, question: string, cutoff: string): VerifiedReply | undefined {
	if (!plan.movement || plan.time !== "current" || plan.codes.length !== 1) return;
	const kind = movementKind(plan, question);
	const day = plan.window?.end ?? date;
	const code = plan.codes[0];
	const group = venue(code);
	const reply: VerifiedReply = { analysis: [], facts: [], issues: [], gaps: [] };
	const add = (section: string, text: string, ...facts: Fact[]) =>
		reply.analysis.push({ section, text, facts, displayed: facts.map(f => f.key), order: reply.analysis.length });
	const all = [...rows.values()];
	const fact = (r: EvidenceRow | undefined, field: string) => {
		if (!r?.code || !r.source.codes.includes(r.code)) return;
		const f = lookup({ row: r.id, field }, rows, plan, date);
		if (typeof f !== "string") return f;
	};
	const clock = (r: EvidenceRow) => r.time?.match(/[ T]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)/)?.[1];
	const before = (r: EvidenceRow) => day < date || (clock(r) ?? "") <= cutoff;
	const today = all.filter(r => r.date === day && before(r));
	const quote = today.find(r => r.code === code && r.source.tool === "tunmeng_market_quotes");
	const peers = (plan.benchmarks ?? []).filter(p => p !== code && venue(p) === group);
	const name = quote?.cells.name;
	const gap = (text: string) => { reply.gaps.push(text); return reply; };
	if (kind === "D3") {
		const bars = recentBars(plan, all, day).filter(r => r.date !== day || before(r));
		const own = bars.filter(r => r.code === code).slice(plan.window ? 0 : -5);
		if (!own.length) return gap("缺少该时段的日线，无法判断区间走势。");
		const pivot = own.reduce((a, b) => Math.abs(measure(a, "change_pct")!) >= Math.abs(measure(b, "change_pct")!) ? a : b);
		const change = fact(pivot, "change_pct");
		if (!change) return gap("未能核实区间涨跌幅。");
		const interval = !plan.window && !/上周|本周|这周|本月|近(?![五5](?:个交易)?[日天])[一二三四五六七八九十两\d]/.test(question) && fact(quote, "chg_5d");
		const pct = measure(quote, "chg_5d");
		if (interval && pct !== undefined) add("结论", "截至 " + day + "，近 5 个交易日" + direction(pct), interval);
		const peer = bars.find(r => r.date === pivot.date && peers.includes(r.code!));
		const other = fact(peer, "change_pct");
		add("走势", "已核实的 " + own.length + " 个交易日里，" + pivot.date + " 单日涨跌幅绝对值最大，" + (interval ? "个股" : change.name || code) +
			direction(measure(pivot, "change_pct")!) + (other ? "，" + (other.name || other.code) + "同日" + direction(measure(peer, "change_pct")!) : "") + "。",
			change, ...other ? [other] : []);
		return gap("仅凭日线无法确认这段走势的直接原因。");
	}
	if (today.some(r => r.source.view === "trade_calendar" && r.source.market === group && /^(否|false|0|休市)$/i.test(r.cells.isTrading))) {
		add("结论", day + " 休市，没有当日盘中涨跌。");
		add("理由", "要复盘上一交易日的走势，可以指定交易日期。");
		return reply;
	}
	const minutes = today.filter(r => r.source.tool === "tunmeng_movement_compare" && r.source.period === "m1");
	const last = minutes.find(r => r.code === code && r.cells.phase.includes("末条"));
	const price = quote && /^\d+(\.\d+)?$/.test(quote.cells.price) && (measure(quote, "price") ?? 0) > 0 && fact(quote, "price");
	const change = fact(quote, "change_percent");
	const pct = measure(quote, "change_percent");
	const point = fact(last, "minute_pct");
	const own = measure(last, "minute_pct");
	const at = last?.time?.slice(11, 16);
	const anchor = price || fact(last, "last");
	if (price) {
		const hasChange = change && pct !== undefined;
		add("结论", day + " 报价 " + price.inline + (hasChange ? "，" + direction(pct) : ""), price, ...hasChange ? [change] : []);
	} else if (anchor && point && own !== undefined) {
		add("结论", day + " " + at + " 报 " + anchor.inline + "，" + direction(own), anchor, point);
	} else return gap("未取得 " + day + " 可核实的报价或分钟价格，无法判断当日涨跌。");
	if (price && (!change || pct === undefined)) reply.gaps.push("报价缺少当日涨跌幅。");
	const aligned = minutes.filter(r => peers.includes(r.code!) && r.time && minutes.some(m => m.code === code && m.time === r.time))
		.sort((a, b) => b.time!.localeCompare(a.time!));
	const peer = plan.quickMovement ? aligned.find(r => /^(sz399|sh000)/.test(r.code!)) : aligned[0];
	const matched = minutes.find(r => r.code === code && r.time === peer?.time);
	const paired = fact(matched, "minute_pct");
	const stock = measure(matched, "minute_pct");
	const other = fact(peer, "minute_pct");
	const ref = measure(peer, "minute_pct");
	if (peer && paired && other && stock !== undefined && ref !== undefined) {
		const delta = round(stock - ref);
		const label = other.name || other.code;
		const difference = delta === 0 ? "两者涨跌幅相同" :
			"个股" + (delta < 0 ? "跑输 " : "跑赢 ") + Math.abs(delta) + " 个百分点";
		const reading = plan.expandMovement ? "" : stock < 0 && delta < 0 ? "仅用大盘走势解释不了这部分跌幅。" :
			stock > 0 && delta > 0 ? "个股涨幅超过了大盘，仅用指数表现解释不了这部分涨幅。" :
			stock * ref > 0 ? "两者方向一致，个股波动没有超过大盘。" : "";
		add("理由", "按 **" + peer.time!.slice(11, 16) + "** 的同分钟数据，个股" + direction(stock) + "，" + label + direction(ref) +
			"，" + difference + "。" + (plan.quickMovement ? reading : ""), paired, other);
	} else reply.gaps.push("缺少同一分钟的基准数据，无法判断个股是否跟随大盘。");
	if (kind === "D2") return gap("当前分时证据不足以核实所问的盘中转折和原因。");
	if (plan.expandMovement) {
		const sector = aligned.find(r => r.code?.startsWith("pt"));
		const local = minutes.find(r => r.code === code && r.time === sector?.time);
		const sectorFact = fact(sector,"minute_pct"), localFact = fact(local,"minute_pct");
		const sectorPct = measure(sector,"minute_pct"), localPct = measure(local,"minute_pct");
		const industry = all.find(r => r.code === code && r.source.view === "profile" && (!r.date || r.date <= day));
		const label = fact(industry,"industry");
		if (label && sectorFact && localFact && label.inline === sectorFact.name && sectorPct !== undefined && localPct !== undefined) {
			const diff = round(localPct - sectorPct);
			add("理由", "再看所属行业。**" + sector!.time!.slice(11,16) + "**，" + label.inline + "行业" + direction(sectorPct) +
				(diff === 0 ? "，个股与行业持平。" : "，个股" + (diff < 0 ? "跑输" : "跑赢") + "行业 **" + Math.abs(diff) + " 个百分点**。"),
				label, sectorFact, localFact);
		} else {
			const snapshot = today.find(r => r.source.tool === "tunmeng_market_quotes" && peers.includes(r.code!) && r.code?.startsWith("pt"));
			const value = fact(snapshot, "change_percent"), pct = measure(snapshot, "change_percent");
			if (value && label && value.name === label.inline && pct !== undefined)
				add("理由", label.inline + "行业当日快照" + direction(pct) + "。没有同分钟数据，暂不比较强弱。", label, value);
			else add("理由", "未能核实所属行业同期走势，暂时无法区分行业和个股因素。");
		}
		const bars = recentBars(plan, all, day).filter(r => r.code === code);
		const prior = bars.at(-2);
		const previous = fact(prior, "change_pct"), priorPct = measure(prior, "change_pct");
		const prevClose = measure(quote, "prev_close");
		if (bars.at(-1)?.date === day && prior?.date && prior.date < day && previous && priorPct !== undefined &&
			prevClose && prevClose === measure(prior, "last")) {
			const pullback = priorPct > 0 && pct !== undefined && pct < 0;
			add("理由", "前一交易日（" + prior.date + "）个股" + direction(priorPct) + "。" +
				(pullback ? "今天是上涨后的回调，卖出动机仍需核实。" : ""), previous, ...pullback && change ? [change] : []);
		}
	}
	const ratio = measure(quote, "volume_ratio");
	const volume = fact(quote, "volume_ratio");
	if (volume && ratio && ratio > 0) add("理由", "量比为 **" + ratio + "**，" +
		(ratio > 1 ? "成交比平时活跃" : ratio < 1 ? "成交比平时清淡" : "成交与平时接近") + "。", volume);
	// Recap headlines express an opinion. Only report the topic, never the
	// full headline, or a proven cause inferred from publication order.
	const events = today.filter(r => name && r.code === code && r.cells.title?.includes(name) && clock(r) &&
		!/[?？]|并非|未见|否认|昨日|昨天|上周|\d+月\d+日/.test(r.cells.title));
	const notice = events.find(r => r.source.view === "notice_list" && topics.test(r.cells.title));
	const news = events.filter(r => r.source.tool === "tunmeng_news");
	const report = news.find(r => /获利盘.{0,4}(兑现|了结|回吐)/.test(r.cells.title) && pct !== undefined && pct < 0);
	const event = notice ?? report ?? news.find(r => topics.test(r.cells.title));
	const title = fact(event, "title");
	if (title && event) {
		const at = clock(event)!.slice(0, 5);
		const topic = event === report ? "获利回吐" : event.cells.title.match(topics)![0];
		const limit = event === report ? "仅凭成交和价格变化，无法确认卖方是否在兑现利润。" :
			"仅凭标题无法确认它与股价波动的因果关系。";
		add("风险", at + (notice ? " 的公司公告涉及" : " 的报道提到") + topic + "。" + limit, title);
	} else add("风险", "目前没有足够证据确认这次波动的直接原因。");
	return reply;
}

// The optional short path is available only for a verifiable, continuous crossing of yesterday's close.
// Every sentence goes through the same scope, slot and comparison checks as a model-written paragraph.
export function verifiedTimeline(plan: Plan, rows: Map<string, EvidenceRow>, date: string, question = "", cutoff = "23:59") {
	if ((plan.movement ?? plan.compare) !== "today" || plan.codes.length !== 1) return;
	const day = plan.movement ? plan.window?.end ?? date : date;
	const minutes = [...rows.values()].filter(r => r.source.tool === "tunmeng_movement_compare" && r.date === day);
	const own = minutes.filter(r => r.code === plan.codes[0]);
	const turn = own.find(r => r.cells.phase.includes("首次分钟末"));
	if (!turn) return;
	const up = turn.cells.phase.includes("翻红");
	const first = own.find(r => r.cells.phase.includes(up ? "样本低点" : "样本高点"));
	const peak = own.find(r => r.cells.phase.includes(up ? "样本高点" : "样本低点"));
	if (!first?.time || !turn.time || !peak?.time || first.time >= turn.time || turn.time >= peak.time) return;
	const change = (r: EvidenceRow) => Number(r.cells.minute_pct) * (up ? 1 : -1);
	if (change(first) >= 0 || change(peak) <= 0) return;
	const pairs = (plan.benchmarks ?? []).map(code => {
		const match = (r: EvidenceRow) => minutes.find(p => p.code === code && p.time === r.time);
		const pivot = match(turn);
		const requested = question.includes(code) || !!pivot?.cells.name && question.includes(pivot.cells.name);
		const priority = requested ? 2 : /(?:^|_)pt/.test(code) ? 1 : 0;
		return { pivot, before: match(first), after: match(peak), priority };
	}).sort((a, b) => b.priority - a.priority);
	const ref = (row: EvidenceRow, field = "minute_pct") => ({ row: row.id, field });
	for (const { pivot, before, after } of pairs) {
		if (!pivot || !before || !after) continue;
		if (!/^[\p{L}\d ·&（）()\-]{2,20}$/u.test(pivot.cells.name)) continue;
		const same = pivot.cells.phase.includes(up ? "首次分钟末翻红" : "首次分钟末翻绿");
		const together = before.cells.phase.includes(up ? "样本低点" : "样本高点");
		const wider = change(peak) > change(after) && change(after) > 0;
		const cross = up ? "翻红" : "翻绿";
		const detail = same ? (together ? "两者" : "个股和{{名称2}}") + "在 {{时刻1}} 同时" + cross :
			"个股在 {{时刻1}} " + cross + "，{{名称2}}当时较昨收为 {{2}}";
		const later = turn.time.slice(11) < "12:00" && peak.time.slice(11) >= "13:00" ? "午后" : "随后";
		const title = (same ? "和{{名称2}}同步" + cross : up ? "先跌后涨" : "先涨后跌") +
			(wider ? "，" + later + (up ? "涨幅" : "跌幅") + (same ? "更大" : "超过{{名称2}}") : "");
		const direction = (r: EvidenceRow) => Number(r.cells.minute_pct) < 0 ? "下跌" : Number(r.cells.minute_pct) > 0 ? "上涨" : "涨跌幅为";
		const analysis: Reply["analysis"] = [
			{ section: "结论", text: title, evidence: [ref(turn), ref(pivot), ref(peak), ref(after)] },
			{ section: "走势", text: "{{时刻1}}，股价一度" + (up ? "跌到" : "涨到") + " {{1}}" +
				(together ? "，{{名称3}}也在这一分钟触及分时" + (up ? "低点" : "高点") : "") + "。",
				evidence: [ref(first, up ? "low" : "high"), ref(first), ref(before)] },
			{ section: "走势", text: "按分钟末价格看，" + detail + "。", evidence: [ref(turn), ref(pivot)] },
			{ section: "走势", text: "到 {{时刻1}}，个股较昨收" + direction(peak) + " {{1}}，{{名称2}}" + direction(after) + " {{2}}。" +
				(wider ? (same ? "仅凭同步走势" : "仅凭这组对照") + "，还解释不了个股为什么" + (up ? "涨得更多" : "跌得更多") + "。" : ""),
				evidence: [ref(peak), ref(after)] },
		];
		// Recap publication time can rule out the article itself, not the underlying information.
		const recap = [...rows.values()].filter(r => r.code === turn.code && r.date === day && r.source.tool === "tunmeng_news" &&
			r.time && r.time.slice(0, 16) > turn.time! && (day < date || r.time.slice(11, 16) <= cutoff) && /[ T]\d\d:\d\d/.test(r.time) &&
			/(?:涨|跌)(?:幅|超)?\d+(?:\.\d+)?%/.test(r.cells.title)).sort((a, b) => a.time!.localeCompare(b.time!))[0];
		if (recap) {
			const topics = [/业绩|季报|年报|净利/.test(recap.cells.title) && "业绩", /目标价/.test(recap.cells.title) && "目标价"].filter(Boolean);
			const subject = topics.length ? "提到" + topics.join("和") + "的报道" : "这篇行情报道";
			analysis.push({ section: "风险", text: subject + "在 {{时刻1}} 才发布，无法解释此前的" + cross + "。",
				evidence: [ref(recap, "title"), ref(turn)] });
		}
		const context: Plan = plan.compare ? { ...plan, kind: "direct", movement: "today", window: undefined } : plan;
		const verified = verifyReply({ analysis }, rows, context, date);
		if (!verified.issues.length) return verified;
	}
}
