// Match a single entry decision. A price move can be background to that
// decision. A request to explain the move requires the full comparison.
const background = /^(?:那么?|请问|它|这只股票|这只|该股|今天|今日|现在|目前|已经|还|又|的|都|[，,。？?])*(?:(?:回调|调整|下跌|大跌|跌)(?:了|这么多|那么多|这么深|之后|以后|后|到这个位置|到这里|到这儿|到现在|这么久)*[，,。？?]?)?(?:那|现在|目前|今天|还|已经|这时候|这个位置)*$/;
const action = /(?:能不能买|能买|可以买|是否可以买|适合买|值得买|可以入手|能入手|值得入手|是不是(?:买入|入手)?机会|是(?:买入|入手)?机会)(?:入)?(?:了)?(?:吗|么|呢)?[。?？!！]*$/;
export function entryQuestion(question: string, noName = false) {
	const q = question.replace(/\s+/g, "");
	const end = q.match(action);
	if (!end || /机构|目标价|分红|新闻|题材|概念|板块|行业|事件|公告|事故|风险|财报|年报|季报|技术|短线|长期|成本|仓位|加仓|持有|补仓|减仓|依据|情况|原因|为何|为什么|为啥|复核|对比|相比|历史|详细|深度|明天|昨天|上周|未来|元|[％%]|上次|前次|如果|假如|要是|现金流|业绩|利润|估值|走势|盘面|跑输|大盘|之后会/.test(q)) return false;
	const lead = q.slice(0, end.index);
	if (background.test(lead)) return true;
	if (noName) return false;
	// Leave name and ticker verification to subject binding.
	const name = lead.replace(/^请问/, "");
	for (let n=2; n<=Math.min(10,name.length); n++) {
		if (!/^[\p{L}\d.*]+$/u.test(name.slice(0,n))) break;
		if (background.test(name.slice(n).replace(/^(?:如何|怎么样)/,""))) return true;
	}
	return false;
}
