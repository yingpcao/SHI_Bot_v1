import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { CFG } from "../src/core/config.ts";

function reply(res: ServerResponse, delta: object) {
	const chunk = (part: object, reason: string | null) => "data: " + JSON.stringify({
		id: "fixture", object: "chat.completion.chunk", model: "offline", created: 1,
		choices: [{ index: 0, delta: part, finish_reason: reason }],
	}) + "\n\n";
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	res.end(chunk({ role: "assistant", ...delta }, null) + chunk({}, "tool_calls" in delta ? "tool_calls" : "stop") + "data: [DONE]\n\n");
}

test("Pi shares data reads and delivers verified facts after one unsuccessful repair", { timeout: 30_000 }, async () => {
	const systemPrompt = (await readFile(new URL("../.pi/SYSTEM.md", import.meta.url), "utf8")).trim() + "\n\n" +
		(await readFile(new URL("../prompts/reply/style.md", import.meta.url), "utf8")).trim();
	const mockDir = await mkdtemp(join(tmpdir(), "shi-pi-"));
	const logPath = join(mockDir, "westock.jsonl");
	const fixturePath = join(mockDir, "westock-preload.mjs");
	const errors: unknown[] = [];
	let turns = 0;
	const server = createServer(async (req, res) => {
		try {
			const data: Buffer[] = [];
			for await (const buffer of req) data.push(buffer);
			const body = JSON.parse(Buffer.concat(data).toString("utf8"));
			const toolNames: string[] = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
			assert.equal(toolNames.length, 22);
			for (const name of ["tunmeng_resolve_subject", "tunmeng_sector_profile"]) assert.ok(toolNames.includes(name));
			for (const name of ["tunmeng_thesis_review", "tunmeng_scenario_return", "tunmeng_decision_diff"]) assert.ok(toolNames.includes(name));
			assert.ok(toolNames.includes("tunmeng_movement_compare"));
			assert.ok(toolNames.includes("tunmeng_market_search"));
			assert.ok(toolNames.includes("tunmeng_submit"));
			assert.ok(!toolNames.some(name => ["read", "write", "bash", "tunmeng_research_read", "tunmeng_tracking"].includes(name)));
			const call = (name: string, args: object) => reply(res, {
				tool_calls: [{ index: 0, id: "call_" + turns, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			});
			const tool = [...body.messages].reverse().find((message: { role: string }) => message.role === "tool");
			switch (turns++) {
				case 0: {
					assert.equal(body.messages[0].role, "system");
					const prompt: string = body.messages[0].content;
					assert.ok(prompt.startsWith(systemPrompt), "Pi must send the complete Shi system prompt");
					const metadata = prompt.slice(systemPrompt.length).replace(/\s*<cwd>\s*[^\n]+\s*<\/cwd>\s*$/, "").trim();
					assert.equal(metadata, "<model>\nYou are powered by the model offline (provider: fixture).\n</model>");
					const content = body.messages.find((message: { role: string }) => message.role === "user").content;
					const request = JSON.parse(typeof content === "string" ? content : content.find((part: { type: string }) => part.type === "text").text);
					assert.deepEqual(request.卡片选项, { 类型: "近期有啥大事", 场景: "catalyst", 关注点: "查财报和重要事件日期。", 标的: "测试公司", 补充问题: "周末催化能参与吗？" });
					call("tunmeng_market_search", { keyword: "测试公司" });
					return;
				}
				case 1:
					assert.match(JSON.stringify(tool), /usAAPL/);
					call("tunmeng_plan", {
						kind: "decision", scenes: [], codes: ["usAAPL"], time: "current",
						window: { start: "2026-12-12" },
					});
					return;
				case 2:
					assert.match(JSON.stringify(tool), /A · 操盘速览/);
					assert.match(JSON.stringify(tool), /独立模式/);
					assert.match(JSON.stringify(tool), /休市/);
					assert.match(JSON.stringify(tool), /披露日/);
					call("tunmeng_market_quotes", { codes: JSON.stringify(["usAAPL"]) });
					return;
				case 3: {
					assert.match(JSON.stringify(tool), /最近报价快照/);
					const row = JSON.stringify(tool).match(/E\d+\.1/)?.[0];
					assert.ok(row);
					call("tunmeng_submit", { structured: {
						facts: [{ row, field: "price", code: "usAAPL" }, { row, field: "price", code: "hk00700" }],
						analysis: [{ section: "下一步", text: "等预约披露后再核对风险。", evidence: [{ row, field: "price" }] }],
					} });
					return;
				}
				case 4:
					assert.match(JSON.stringify(tool), /scope_mismatch/);
					call("tunmeng_submit", { structured: {
						facts: [{ row: "E999.1", field: "price" }],
						gaps: ["报告披露时间还需核对。"],
					} });
					return;
				default: assert.fail("已校验答复后不应再次调用模型");
			}
		} catch (error) {
			errors.push(error);
			res.writeHead(500).end(String(error));
		}
	});
	const workspace = join(mockDir, "workspace");
	const previous = { piDir: process.env.SHI_PI_DIR, options: process.env.NODE_OPTIONS, workspace: process.env.SHI_WORKSPACE_DIR,
		pi: CFG.pi, westock: CFG.westock };
	try {
		await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		await writeFile(join(mockDir, "models.json"), JSON.stringify({ providers: { fixture: {
			baseUrl: "http://127.0.0.1:" + address.port + "/v1", api: "openai-completions", apiKey: "fixture",
			models: [{ id: "offline", reasoning: false, contextWindow: 64000, maxTokens: 2048 }],
		} } }));
		await writeFile(fixturePath, [
			"import { appendFileSync } from 'node:fs';",
			"const args = process.argv.slice(1).map((arg, i) => i ? arg : arg.split(/[\\\\/]/).at(-1));",
			"appendFileSync(" + JSON.stringify(logPath) + ", JSON.stringify(['start', ...args]) + '\\n');",
			"const outputs = {search:'| code | name |\\n| --- | --- |\\n| usAAPL | 测试公司 |', quote:'| code | name | price | time |\\n| --- | --- | --- | --- |\\n| usAAPL | 测试公司 | 22 | 2026-12-11 14:00 |', 'trade-calendar':'2026-12-12 休市', calendar:'测试公司投资事件', disclosure:'测试公司预约披露日'};",
			"setTimeout(() => { appendFileSync(" + JSON.stringify(logPath) + ", JSON.stringify(['done', ...args]) + '\\n'); console.log(outputs[args[0]] || '暂无可用记录'); }, args[0] === 'search' ? 5 : 180);",
			"await new Promise(resolve => setTimeout(resolve, args[0] === 'search' ? 10 : 200)); process.exit(0);",
		].join("\n"));
		process.env.SHI_PI_DIR = mockDir;
		process.env.SHI_WORKSPACE_DIR = workspace;
		process.env.NODE_OPTIONS = "--import=" + pathToFileURL(fixturePath).href;
		CFG.pi = { model: "fixture/offline", thinking: "off" };
		CFG.westock = { executable: process.execPath };
		const { consult } = await import("../src/agent/consult.ts");
		const response = await consult({ scope: "test-pi", text: "测试公司\n周末催化能参与吗？",
			intake: { topic: "catalyst", subject: "测试公司", question: "周末催化能参与吗？" },
			time: Date.parse("2026-12-11T08:00:00Z"), noteDirectory: mockDir }, { timeoutMs: 10_000 });
		assert.deepEqual(errors, []);
		assert.equal(turns, 5);
		assert.ok(response.answered, response.text);
		assert.equal(response.partial, true);
		assert.match(response.text, /公开市场数据/);
		assert.match(response.text, /报价快照 22/);
		assert.match(response.text, /报告披露时间还需核对/);
		assert.doesNotMatch(response.text, /hk00700|E999/);
		assert.deepEqual(response.codes, ["usAAPL"]);
		const archives = await readdir(join(workspace, "archive"));
		assert.equal(archives.length, 1);
		const archive = join(workspace, "archive", archives[0]);
		const summary = JSON.parse(await readFile(join(archive, "summary.json"), "utf8"));
		assert.equal(summary.source, "sdk");
		assert.equal(summary.consultation, "partial");
		assert.equal(summary.delivery, "not_attempted");
		assert.deepEqual(await readdir(join(workspace, "runs")), []);
		const journal = await readFile(join(archive, "audit.jsonl"), "utf8");
		assert.doesNotMatch(journal, /测试公司|报价快照|usAAPL/);
		const events = journal.trim().split("\n").map(line => JSON.parse(line));
		assert.ok(events.some(event => event.event === "model_timing" && event.durationMs >= 0 &&
			event.firstDeltaMs >= 0 && event.inputTokens >= 0 && event.outputTokens >= 0));
		assert.ok(events.some(event => event.event === "market_read" && event.tool === "tunmeng_fundamentals"));
		assert.deepEqual(events.filter(event => event.event === "reply_check").map(event => event.codes), [["scope_mismatch"], ["row_unknown"]]);
		assert.equal(events.filter(event => event.event === "submit_retry").length, 1);
		assert.equal(events.filter(event => event.event === "reply_partial").length, 1);
		const observations: string[][] = (await readFile(logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
		assert.deepEqual(observations.find(([stage, command]) => stage === "start" && command === "trade-calendar"),
			["start", "trade-calendar", "--market", "us", "--date", "2026-12-12"]);
		assert.equal(observations.filter(([stage, command]) => stage === "start" && command === "quote").length, 1);
		const firstFinish = observations.findIndex(([stage, command]) => stage === "done" && command !== "search");
		assert.ok(observations.slice(0, firstFinish).filter(([stage, command]) => stage === "start" && command !== "search").length >= 2,
			"dependent search completes first, then multiple CLI jobs overlap");
	} finally {
		if (previous.piDir === undefined) delete process.env.SHI_PI_DIR; else process.env.SHI_PI_DIR = previous.piDir;
		if (previous.options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous.options;
		if (previous.workspace === undefined) delete process.env.SHI_WORKSPACE_DIR; else process.env.SHI_WORKSPACE_DIR = previous.workspace;
		CFG.pi = previous.pi;
		CFG.westock = previous.westock;
		server.closeAllConnections();
		if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
		await rm(mockDir, { recursive: true, force: true });
	}
});

async function checkTerminal(directPi: boolean) {
	const directory = await mkdtemp(join(tmpdir(), "shi-terminal-"));
	const observed: { text: string; mode: string; prior?: { codes: string[]; answer: string } }[] = [];
	const errors: unknown[] = [];
	let awaitingCancel = false, connectionClosed = false, calls = 0;
	const firstQuestion = directPi ? "工商银行最近怎么样，能买入吗" : "核定 hk00700";
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.url, "/v1/chat/completions");
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			assert.equal(body.tools.length, 22);
			const user = body.messages.find((message: { role: string }) => message.role === "user");
			const submitted = typeof user.content === "string" ? user.content :
				user.content.find((part: { type: string }) => part.type === "text").text;
			const request = JSON.parse(submitted);
			const text: string = request.本轮用户请求;
			const tools = body.messages.filter((message: { role: string }) => message.role === "tool");
			if (!tools.length) observed.push({ text, mode: request.模式, prior: request.前一轮可引用的会话资料 });
			if (text === "取消测试") {
				res.once("close", () => { connectionClosed = true; });
				awaitingCancel = true;
				return;
			}
			const call = (name: string, args: object) => reply(res, {
				tool_calls: [{ index: 0, id: "terminal_" + calls++, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			});
			if (!tools.length) {
				const codes = request.本轮核定标的?.codes ?? request.前一轮可引用的会话资料?.codes ?? [];
				if (text === firstQuestion) assert.deepEqual(codes, [directPi ? "sh601398" : "hk00700"]);
				call("tunmeng_plan", { kind: "direct", time: "current", scenes: [], codes });
			} else if (tools.length === 1 && text === "补充条件") {
				call("tunmeng_submit", { answer: " " });
			} else if (tools.length === 1 || (text === "补充条件" && tools.length === 2)) {
				if (tools.length === 2) assert.match(JSON.stringify(tools.at(-1)), /请提交有效答复/);
				call("tunmeng_submit", { answer: `正式答复｜${text}` });
			} else assert.fail("已校验答复后不应再次调用模型");
		} catch (error) {
			errors.push(error);
			res.writeHead(500).end();
		}
	});
	let child: ReturnType<typeof spawn> | undefined;
	try {
		await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const modelConfig = {
			baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "fixture",
			models: [{ id: "offline", reasoning: false, contextWindow: 64000, maxTokens: 2048 }],
		};
		await writeFile(join(directory, "models.json"), JSON.stringify({ providers: { fixture: modelConfig } }));
		await writeFile(join(directory, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "offline" }));
		const project = join(directory, "project");
		await mkdir(project);
		await Promise.all([
			cp(new URL("../src/", import.meta.url), join(project, "src"), { recursive: true }),
			cp(new URL("../.pi/", import.meta.url), join(project, ".pi"), { recursive: true }),
			cp(new URL("../prompts/", import.meta.url), join(project, "prompts"), { recursive: true }),
			cp(new URL("../package.json", import.meta.url), join(project, "package.json")),
			symlink(fileURLToPath(new URL("../node_modules/", import.meta.url)), join(project, "node_modules"),
				process.platform === "win32" ? "junction" : "dir"),
			writeFile(join(project, "config.json"), JSON.stringify({ pi: { model: "fixture/offline", thinking: "off" },
				westock: { executable: process.execPath } })),
		]);
		const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
		const shiArgs = (manifest.scripts.shi as string).split(" ").slice(1);
		const args = directPi
			? [shiArgs[2], "--approve", "--no-mcp", "--session-dir", ""]
			: shiArgs;
		const outerDir = join(directory, "outer");
		if (directPi) {
			await mkdir(outerDir);
			await writeFile(join(outerDir, "models.json"), JSON.stringify({ providers: {
				outer: { ...modelConfig, baseUrl: `http://127.0.0.1:${address.port}/outer` },
			} }));
			await writeFile(join(outerDir, "settings.json"), JSON.stringify({ defaultProvider: "outer", defaultModel: "offline" }));
		}
		const sessionDirIndex = args.indexOf("--session-dir");
		assert.ok(sessionDirIndex >= 0);
		args[sessionDirIndex + 1] = join(directory, "transcripts");
		const workspace = join(directory, "workspace");
		const preload = join(directory, "stock-search.mjs");
		await writeFile(preload, [
			"if (process.argv[1]?.split(/[\\\\/]/).at(-1) === 'search' && process.argv[2] === '工商银行') {",
			"console.log('| code | name |\\n| --- | --- |\\n| sh601398 | 工商银行 |'); process.exit(0); }",
		].join("\n"));
		child = spawn(process.execPath, [...args, "--mode", "rpc"], { cwd: project, windowsHide: true,
			env: { ...process.env, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
				SHI_PI_DIR: directory, PI_CODING_AGENT_DIR: outerDir, SHI_WORKSPACE_DIR: workspace }, stdio: ["pipe", "pipe", "pipe"] });
		const rpc = child;
		const output: { id?: string; type: string; success?: boolean; statusText?: string; data?: { sessionFile?: string; model?: { provider: string } }; error?: string }[] = [];
		const lines = createInterface({ input: rpc.stdout! });
		lines.on("line", line => { try { output.push(JSON.parse(line)); } catch { /* Startup diagnostics are on stderr. */ } });
		let diagnostic = "";
		rpc.stderr!.setEncoding("utf8").on("data", chunk => { diagnostic += chunk; });
		const waitFor = async <T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> => {
			const end = Date.now() + 5000;
			while (Date.now() < end) {
				const value = await read();
				if (value !== undefined) return value;
				if (rpc.exitCode !== null) break;
				await delay(25);
			}
			throw new Error(`等待终端测试结果超时 ${diagnostic} ${errors.map(error => String(error)).join(" | ")}\n${JSON.stringify(output.slice(-5))}`);
		};
		let seq = 0;
		const command = async (type: string, fields = {}) => {
			const id = `command-${++seq}`;
			rpc.stdin!.write(JSON.stringify({ id, type, ...fields }) + "\n");
			const response = await waitFor(() => output.find(event => event.id === id && event.type === "response"));
			assert.ok(response.success, response.error);
			return response.data;
		};
		const transcript = async (path: string) => {
			try { return await readFile(path, "utf8"); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
				throw error;
			}
		};
		const initial = await command("get_state");
		assert.ok(initial?.sessionFile);
		assert.equal(initial.model?.provider, directPi ? "outer" : "shi");
		const firstFile = initial.sessionFile;
		await command("prompt", { message: directPi ? "/consult " + firstQuestion : firstQuestion });
		const first = await waitFor(async () => {
			const contents = await transcript(firstFile);
			return contents.includes("shi-confirmed-turn") ? contents : undefined;
		});
		assert.ok(first.includes("正式答复｜" + firstQuestion));
		assert.equal(observed[0].text, firstQuestion);
		assert.equal(observed[0].mode, directPi ? "/consult 深度拆解" : "按请求判断");
		for (const stage of ["准备咨询", "模型分析", "查询 WeStock", "校验答复"]) {
			assert.ok(output.some(event => event.statusText?.includes(stage + " · 已等待")));
		}
		assert.equal(output.filter(event => event.statusText).at(-1)?.statusText, "Shi · /consult 深度分析");
		assert.equal((await command("get_state"))?.model?.provider, "shi");
		await command("prompt", { message: directPi ? "补充条件" : "/consult 补充条件" });
		await waitFor(async () => (await transcript(firstFile)).includes('"user":"补充条件"') ? true : undefined);
		assert.deepEqual(observed[1].prior, { user: firstQuestion, codes: [directPi ? "sh601398" : "hk00700"], answer: "正式答复｜" + firstQuestion });
		assert.equal(observed[1].mode, directPi ? "按请求判断" : "/consult 深度拆解");
		await command("new_session");
		await command("prompt", { message: directPi ? "/consult 解释概念" : "解释概念" });
		const second = await command("get_state");
		assert.ok(second?.sessionFile && second.sessionFile !== firstFile);
		await waitFor(async () => (await transcript(second.sessionFile!)).includes("shi-confirmed-turn") ? true : undefined);
		assert.equal(observed[2].prior, undefined);
		await command("switch_session", { sessionPath: firstFile });
		await command("prompt", { message: "取消测试" });
		await waitFor(() => awaitingCancel ? true : undefined);
		assert.equal(observed[3].prior?.answer, "正式答复｜补充条件");
		assert.equal((await readdir(join(workspace, "runs"))).length, 1);
		await command("abort");
		await waitFor(() => connectionClosed ? true : undefined);
		await waitFor(() => output.filter(event => event.statusText).at(-1)?.statusText === "Shi · /consult 深度分析" ? true : undefined);
		assert.doesNotMatch(await transcript(firstFile), /"user":"取消测试"/);
		const archives = await waitFor(async () => {
			const entries = await readdir(join(workspace, "archive"));
			return entries.length === 4 ? entries : undefined;
		});
		const summaries = await Promise.all(archives.map(async id => JSON.parse(await readFile(join(workspace, "archive", id, "summary.json"), "utf8"))));
		assert.equal(summaries.filter(summary => summary.source === "terminal" && summary.consultation === "answered" && summary.delivery === "delivered").length, 3);
		assert.equal(summaries.filter(summary => summary.consultation === "cancelled" && summary.delivery === "not_attempted").length, 1);
		assert.deepEqual(errors, []);
	} finally {
		if (child && child.exitCode === null && child.signalCode === null) {
			const exited = once(child, "close");
			child.kill();
			await exited;
		}
		server.closeAllConnections();
		if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
		await rm(directory, { recursive: true, force: true });
	}
}

test("The Shi terminal CLI persists verified answers, resumes them and cancels an active consultation", { timeout: 35_000 }, () => checkTerminal(false));
test("The raw Pi CLI switches to Shi for /consult and uses the project's separate model settings", { timeout: 35_000 }, () => checkTerminal(true));
