import { CFG } from "./core/config.ts";
import { collectConsultRuns, startConsultRun } from "./core/consult-runs.ts";
import { run } from "./core/exec.ts";

async function main([command, ...args]: string[]) {
	if (command === "bot") {
		await (await import("./im/service.ts")).runBot(args);
		return;
	}
	if (command === "consult") {
		const prompt = args.join(" ").trim();
		if (!prompt) throw new Error("用法 npm run consult -- \"股票名称或代码 + 你的问题\"");
		const { consult } = await import("./agent/consult.ts");
		const deep = /^\/consult(?:\s|$)/i.test(prompt);
		const text = deep ? prompt.replace(/^\/consult(?:\s+|$)/i, "") : prompt;
		if (!text.trim()) throw new Error("请在 /consult 后提供标的和问题。");
		const audit = startConsultRun("cli", deep);
		let printed = false;
		try {
			const result = await consult({ scope: "cli", text, deep }, { run: audit, baseline: "auto" });
			audit?.record({ event: "delivery_start" });
			console.log(result.text);
			printed = true;
			if (result.answered) {
				try { result.commit(); }
				catch (error) { audit?.record({ event: "state_save_failed" }); throw error; }
			} else process.exitCode = 1;
		} finally { audit?.finish(printed ? "delivered" : "not_attempted"); }
		return;
	}
	if (command === "logs:gc") {
		const report = collectConsultRuns();
		console.log(JSON.stringify(report, null, 2));
		if (report.failed.length) process.exitCode = 1;
		return;
	}
	if (command === "doctor") {
		const { loadReplyTemplates } = await import("./agent/reply/templates.ts");
		const { driveEnabled } = await import("./agent/baseline-drive.ts");
		console.log("估值基线", driveEnabled() ? "本地 + Google Drive（检测到授权文件，未联网）" :
			CFG.baseline?.drive === false ? "仅本地（云盘已关闭）" : "仅本地（未检测到 scripts/token.json）");
		console.log("回复模板", Object.keys(loadReplyTemplates().profiles).join("、"));
		const binary = CFG.westock?.executable || "westock";
		const checks = await Promise.all([
			run(binary, ["--version"], { timeoutMs: 6000 }),
			run(binary, ["trade-calendar", "--help"], { timeoutMs: 6000 }),
		]);
		console.log("Node", process.version);
		console.log("WeStock", checks[0].code === 0 ? checks[0].out.trim() : "命令不可用");
		console.log("A/HK/US 交易日历", checks[1].code === 0 && /--market/.test(checks[1].out) ? "支持按市场查询" : "请检查 westock 版本及 PATH");
		const { configuredModel } = await import("./agent/consult.ts");
		await configuredModel();
		console.log("Pi 模型", CFG.pi?.model || "使用 Pi 默认模型；请在独立 Pi 目录配置模型鉴权");
		console.log("飞书", CFG.feishu?.enabled ? "已启用；用 npm run bot -- status 查看连接" : "未启用");
		console.log("钉钉", CFG.dingtalk?.enabled ? "已启用；用 npm run bot -- dingtalk status 查看连接" : "未启用");
		if (checks.some(check => check.code !== 0) || !/--market/.test(checks[1].out)) process.exitCode = 1;
		return;
	}
	throw new Error("可用入口为 npm run consult、npm run bot、npm run doctor、npm run logs:gc。");
}

try { await main(process.argv.slice(2)); }
catch (error) {
	console.error(error instanceof Error ? error.message : "运行失败");
	process.exitCode = 1;
}
