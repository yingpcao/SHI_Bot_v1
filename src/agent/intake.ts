import type { Plan } from "./routes.ts";

type Topic = {
	label: string;
	button: string;
	scene: Plan["scenes"][number] | "quote";
	hint: string;
	example: string;
	focus: string;
	submit: string;
};

export const INTAKE_TOPICS = {
	quote: {
		label: "查最新行情", button: "查行情", scene: "quote", hint: "看现价、涨跌幅和报价时间。",
		example: "贵州茅台 或 600519", focus: "也可以指定日期", submit: "查行情",
	},
	drawdown: {
		label: "为什么涨跌", button: "找原因", scene: "drawdown", hint: "对照大盘和公告找原因。",
		example: "英伟达 或 NVDA", focus: "想看哪几天？", submit: "查原因",
	},
	timing: {
		label: "现在能买吗", button: "能买吗", scene: "timing", hint: "看买入时机和潜在风险。",
		example: "腾讯控股 或 00700", focus: "打算持有多久？", submit: "看时机",
	},
	hold: {
		label: "还要拿着吗", button: "还拿吗", scene: "timing", hint: "看持有理由和减仓信号。",
		example: "宁德时代 或 300750", focus: "最担心什么？", submit: "看风险",
	},
	valuation: {
		label: "现在贵不贵", button: "贵不贵", scene: "valuation", hint: "结合盈利和同行估值看现价。",
		example: "贵州茅台 或 600519", focus: "想和哪家公司比？", submit: "看估值",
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
	{ title: "股价涨跌", topics: ["quote", "drawdown"] },
	{ title: "买入与持有", topics: ["timing", "hold"] },
	{ title: "选股与跟踪", topics: ["valuation", "income", "catalyst", "etf"] },
] as const satisfies { title: string; topics: IntakeTopic[] }[];

export interface ConsultationIntake {
	topic: IntakeTopic;
	subject: string;
	question?: string;
}

export function isIntakeTopic(value: unknown): value is IntakeTopic {
	return typeof value === "string" && Object.hasOwn(INTAKE_TOPICS, value);
}
