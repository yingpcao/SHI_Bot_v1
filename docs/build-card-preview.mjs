import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { mock } from "node:test";
import { INTAKE_TOPICS } from "../src/agent/intake.ts";
import { leaveHint, trackProgress } from "../src/im/progress.ts";

// Generate static examples from the same state changes as the bot. No platform or market requests.
const example = {};
const tools = { business:"fundamentals", add:"news", exit:"market_history", challenge:"fundamentals",
	quote:"market_quotes", drawdown:"news", recent:"market_history", timing:"market_history", hold:"events_risk",
	valuation:"fundamentals", income:"fundamentals", catalyst:"events_risk", etf:"etf" };
mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_790_000_000_000 });
async function tick(ms) {
	mock.timers.tick(ms);
	await new Promise(resolve => setImmediate(resolve));
}
for (const key of Object.keys(INTAKE_TOPICS)) {
	const frames = example[key] = [];
	const job = trackProgress("dingtalk", async stage => { frames.push(stage); }, true, key);
	await tick(1000);
	job.observe({ event:"dequeued" });
	job.observe({ event:"tool_start", tool:"tunmeng_market_search" });
	await tick(5000);
	const tool = "tunmeng_" + tools[key];
	job.observe({ event:"tool_start", tool });
	await tick(5000);
	job.observe({ event:"market_read", tool, usable:true, durationMs:600 });
	await tick(5000);
	if (key === "challenge") {
		for (const name of ["news", "fundamentals", "market_quotes"])
			job.observe({ event:"market_read", tool:"tunmeng_" + name, usable:true, durationMs:500 });
		job.observe({ event:"model_turn" });
		await tick(5000);
		await tick(30000);
		await tick(30000);
	}
	job.observe({ event:"tool_start", tool:"tunmeng_submit" });
	await tick(5000);
	await job.finish("sent", true);
}
mock.timers.reset();

const model = ["src/agent/intake.ts","src/im/intake-cards.ts"].map(file=>stripTypeScriptTypes(readFileSync(file,"utf8")).replace(/^import .*$/gm,"").replaceAll("export ","").replace(/[ \t]+$/gm,"").replace(/\n{3,}/g,"\n\n")).join("\n");

// Keep the preview portable. Only this block is generated, the surrounding HTML is authored in place.
const file = "docs/shi-card-preview.html";
const template = readFileSync(file, "utf8");
const data = [
	"/* shi-data:start */",
	'const randomUUID = () => "local";',
	"const leaveHint = " + JSON.stringify(leaveHint) + ";",
	model.trim(),
	"const examples = " + JSON.stringify(example, null, "\t") + ";",
	"/* shi-data:end */",
].join("\n");
const marker = /\/\* shi-data:start \*\/[\s\S]*?\/\* shi-data:end \*\//;
if (!marker.test(template)) throw new Error("Missing generated data markers in " + file);
writeFileSync(file, template.replace(marker, () => data));
