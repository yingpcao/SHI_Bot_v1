import type { Plan } from "./routes.ts";

type Topic = {
	label: string;
	button: string;
	scene: Plan["scenes"][number] | "quote";
	hint: string;
	example: string;
	focus: string;
	submit: string;
	brief?: string;
	prompts?: readonly string[];
	analysis?: string;
	movement?: Plan["movement"];
};

export const INTAKE_TOPICS = {
	business: {
		label: "这家公司靠什么赚钱？", button: "基本面", scene: "valuation", hint: "看盈利质量和竞争优势",
		example: "贵州茅台 或 600519", focus: "看好哪块业务？", submit: "看公司",
		brief: "靠什么赚钱", prompts: ["利润有水分吗", "优势能保持吗", "增长靠什么"],
		analysis: "说明主营如何赚钱，核对利润与经营现金流是否匹配。找出增长动力、竞争优势及可能削弱它的信号，区分一次性收益和持续经营。",
	},
	quote: {
		label: "查最新行情", button: "查行情", scene: "quote", hint: "看现价、涨跌幅和报价时间。",
		example: "贵州茅台 或 600519", focus: "也可以指定日期", submit: "查行情",
	},
	drawdown: {
		label: "今天为什么涨跌？", button: "看今天", scene: "drawdown", movement: "today", hint: "看大盘、同行和公司消息",
		example: "华锡有色 或 600301", focus: "哪一段让你在意？", submit: "找原因",
		brief: "今天为何涨跌", prompts: ["跟着板块走吗", "冲高又回落", "有新公告吗"],
		analysis: "先核对交易日、报价时间和实际涨跌方向。对照同期大盘和同行，再按时间核对公司公告、行业消息。说明哪种解释证据最强、还缺什么。盘后信息不能解释此前的盘中走势，只有日线不能认定盘中路径。休市、停牌或尚未开盘时标明状态与最近可用交易日，不把前一日当今天。",
	},
	recent: {
		label: "最近这波涨跌，怎么回事？", button: "看近期", scene: "drawdown", movement: "recent", hint: "默认看近 5 个交易日",
		example: "新金路 或 000510", focus: "想看多长时间？", submit: "看走势",
		brief: "近5日波动解读", prompts: ["和同行比一比", "哪天变化最大", "近一个月"],
		analysis: "默认复盘近五个交易日，用户指定区间优先。核对实际起止日和连续日线，引用对应的区间涨跌字段。找出关键转折，对照同段大盘、同行与当时已公开的公告，区分短期波动和经营预期变化。说明哪项后续证据值得关注。样本不足只说覆盖的时段，不能用单日快照代替区间表现。",
	},
	timing: {
		label: "现在买，还是再等等？", button: "能买吗", scene: "timing", hint: "看买入前提和等待条件",
		example: "腾讯控股 或 00700", focus: "打算持有多久？", submit: "看时机",
		brief: "现在买还是等", prompts: ["担心追高", "想长期持有", "刚涨怕错过"],
		analysis: "从尚未买入的角度，说明现价已经反映了怎样的预期。分别给出现在买入要满足的前提、决定等待的理由和一个值得等的验证信号，不假设用户有仓位。",
	},
	add: {
		label: "跌了，值得补仓吗？", button: "能补吗", scene: "drawdown", hint: "分清价格下跌和价值变化",
		example: "山东黄金 或 600547", focus: "为什么想补仓？", submit: "看条件",
		brief: "跌了是机会吗", prompts: ["想摊低成本", "担心业绩变差", "仓位已经很重"],
		analysis: "先核实涨跌与时段，区分市场波动和盈利预期下修。假设今天没有持仓，重审买入理由。分别说明可考虑加仓、先观察、停止加仓的条件和集中风险，不把摊低成本当作理由。",
	},
	hold: {
		label: "还值得继续持有吗？", button: "还拿吗", scene: "drawdown", hint: "复核当初的买入理由",
		example: "宁德时代 或 300750", focus: "当初为什么买？", submit: "看变化",
		brief: "买入理由还在吗", prompts: ["一直没涨", "业绩不及预期", "担心利润回吐"],
		analysis: "从已经持有的角度，把原先的买入理由与最新公告、经营和估值证据逐项核对，区分短期波动与前提改变。说明继续持有和重新考虑减仓或退出的分界。未说明买入理由时标明假设，不臆测成本和盈亏。",
	},
	exit: {
		label: "什么时候该卖？", button: "该卖吗", scene: "timing", hint: "区分减仓和退出的信号",
		example: "工商银行 或 601398", focus: "为什么想卖？", submit: "看信号",
		brief: "减仓或退出信号", prompts: ["有盈利想落袋", "被套想回本", "买入逻辑变了"],
		analysis: "分清估值透支、基本面变坏与短线波动。给出继续持有、减仓和退出各自的触发证据与误判风险。不能单凭盈亏或回本价判断。",
	},
	valuation: {
		label: "现在贵不贵", button: "贵不贵", scene: "valuation", hint: "看现价需要怎样的增长",
		example: "美格智能 或 002881", focus: "想和谁比较？", submit: "看估值",
		brief: "估值与增长预期", prompts: ["合理价值区间", "增长放缓会怎样", "和同行比"],
		analysis: "说明当前价格需要怎样的盈利和增长支撑。对照可核验的保守、基准和乐观情景，指出各自成立条件、安全边际与最敏感假设。资料不足时不虚构区间。",
	},
	challenge: {
		label: "挑战我的判断", button: "找反证", scene: "valuation", hint: "找出可能推翻判断的证据",
		example: "美格智能 或 002881", focus: "说说你的判断", submit: "找反证",
		prompts: ["订单多了，利润就会涨", "跌了这么多，应该便宜了", "龙头的优势能一直保持"],
		analysis: "把用户的看法改写为可检验的假设。未提供观点时选择影响估值的一个关键前提，标明是待验证假设，不归因于用户。列出支持证据、最有力的反证或替代解释、改变判断的条件和下一项可核验指标。不编造反证。",
	},
	income: {
		label: "分红稳不稳", button: "看分红", scene: "income", hint: "看历年分红和现金流。",
		example: "中国移动 或 00941", focus: "派息日或回购", submit: "看分红",
	},
	catalyst: {
		label: "近期有啥大事", button: "查日程", scene: "catalyst", hint: "查财报和重要事件日期。",
		example: "苹果 或 AAPL", focus: "例如未来两周", submit: "查日程",
	},
	etf: {
		label: "ETF 怎么选", button: "选ETF", scene: "etf", hint: "看跟踪指数、持仓和费率。",
		example: "沪深300ETF 或 510300", focus: "另一只ETF代码", submit: "看ETF",
	},
} as const satisfies Record<string, Topic>;

export type IntakeTopic = keyof typeof INTAKE_TOPICS;
export const MENU_GROUPS = [
	{ title: "为什么涨跌", topics: ["drawdown", "recent"] },
	{ title: "看懂公司", topics: ["business", "valuation"] },
	{ title: "买卖怎么选", topics: ["timing", "hold"] },
] as const satisfies { title: string; topics: IntakeTopic[] }[];
export const MORE_TOPICS = ["add", "exit", "quote", "income", "catalyst", "etf"] as const satisfies readonly IntakeTopic[];

export function intakeFocus(key: IntakeTopic) {
	const topic: Topic = INTAKE_TOPICS[key];
	return topic.analysis ?? topic.hint;
}

export interface ConsultationIntake {
	topic: IntakeTopic;
	subject: string;
	question?: string;
}

export function isIntakeTopic(value: unknown): value is IntakeTopic {
	return typeof value === "string" && Object.hasOwn(INTAKE_TOPICS, value);
}
