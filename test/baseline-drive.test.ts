import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { checksum, createLocalBaselineReader } from "../src/agent/baseline.ts";
import { createBaselineReader, createDriveSource } from "../src/agent/baseline-drive.ts";
import { createShiExtension } from "../src/agent/extension.ts";
import { CFG } from "../src/core/config.ts";
import type { ConsultEvent, ConsultRun } from "../src/core/consult-runs.ts";

const day = "2026-12-17", previous = "2026-12-16", code = "002979.SZ";
const filename = (date: string, symbol = code) => "VALUATION_BASELINE-雷赛智能-" + symbol + "-" + date + ".json";
function body(date: string, extra: Record<string, unknown> = {}) {
	return JSON.stringify({ code, name: "雷赛智能", currency: "CNY", date, asOf: date, imported: date, version: "v1",
		scenarios: [{ id: "S1", name: "基准", range: "12-20 元" }], documents: { report: { text: "内部原文" } }, ...extra });
}

async function fixture(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "shi-drive-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const events: ConsultEvent[] = [];
	const audit: ConsultRun = { id: "offline", record: event => events.push(event), finish() {}, setOutcome() {} };
	return { directory, events, audit };
}

test("多轮和多股共用一次索引，按市场精确下载并复用缓存，原文与路径不进入模型或审计", async t => {
	const { directory, events, audit } = await fixture(t);
	const calls: string[][] = [];
	const text = body(previous);
	const source = createDriveSource(async args => {
		calls.push(args);
		if (args[0] === "--baseline-index") return JSON.stringify([
			{ id: "wrong", name: filename(day, "002979.SH") },
			{ id: "unsafe", name: filename(day).replace("雷赛智能", "../secret") },
			{ id: "future", name: filename("2026-12-18") },
			{ id: "old", name: filename(previous), modified: "2026-12-16T01:00:00Z" },
			{ id: "right", name: filename(previous), modified: "2026-12-16T02:00:00Z", md5: checksum(text) },
		]);
		return text;
	});
	const a = createBaselineReader(audit, directory, source);
	const b = createBaselineReader(audit, directory, source);
	const [first, second, miss] = await Promise.all([
		a.readPublished(code, day), b.readPublished("sz002979", day), a.readPublished("sh600089", day),
	]);
	assert.ok(first);
	assert.deepEqual(first, second);
	assert.equal(miss, undefined);
	assert.doesNotMatch(first.shareableSummary, /内部原文|secret/);
	assert.equal(await readFile(join(directory, code, "drive", filename(previous)), "utf8"), text);
	assert.deepEqual(await a.readPublished(code, day), first);
	assert.deepEqual(await createLocalBaselineReader(directory).readPublished(code, day), first);
	assert.deepEqual(calls, [["--baseline-index"], ["--baseline-file", "right"]]);
	assert.deepEqual(await readdir(directory), [code]);
	assert.deepEqual(await readdir(join(directory, code, "drive")), [filename(previous)]);
	assert.match(JSON.stringify(events.at(-1)), /"source":"cache"/);
	assert.doesNotMatch(JSON.stringify(events), /002979|right|secret|内部原文|雷赛/);
});

test("先校验再发布，坏版和未来发布逐份回退，云端同日修订只替换自动缓存", async t => {
	const { directory, audit } = await fixture(t);
	const local = join(directory, "sz002979");
	await mkdir(local);
	const older = "2026-12-14";
	await writeFile(join(local, filename(older)), body(older));
	const files: Record<string, string> = {
		mismatch: body(day, { code: "002881.SZ" }),
		future: body(day, { imported: "2026-12-18" }),
		invalid: "{",
		changed: body(day),
		valid: body(previous),
	};
	let count = 0;
	const drive = createDriveSource(async ([flag, id]) => {
		if (flag === "--baseline-index") return JSON.stringify(Object.keys(files).map(key => ({
			id: key, name: filename(key === "valid" ? previous : day), md5: key === "changed" ? checksum("different") : checksum(files[key]),
		})));
		count++;
		return files[id];
	}, 0);
	const read = createBaselineReader(audit, directory, drive);
	assert.equal((await read.readPublished(code, day))?.evidenceThrough, previous);
	assert.equal(count, 5);
	const cached = join(directory, code, "drive");
	assert.deepEqual(await readdir(cached), [filename(previous)]);
	files.valid = body(previous, { version: "v2" });
	assert.equal((await read.readPublished(code, day))?.version, "v2");
	assert.equal(await readFile(join(cached, filename(previous)), "utf8"), files.valid);
	const manual = body(previous, { version: "手工版" });
	await writeFile(join(local, filename(previous)), manual);
	assert.equal((await read.readPublished(code, day))?.version, "手工版");
	files.future = body(day, { version: "v3" });
	assert.equal((await read.readPublished(code, day))?.version, "v3");
	assert.equal(await readFile(join(local, filename(previous)), "utf8"), manual);
	assert.equal((await createLocalBaselineReader(directory).readPublished(code, previous))?.version, "手工版");
});

test("未联网、未授权和云盘故障保留本地结果，无报告不建空目录，非股票不发起云查询", async t => {
	const { directory, events, audit } = await fixture(t);
	let calls = 0;
	const source = createDriveSource(async () => { calls++; throw new Error("private token details"); });
	const reader = createBaselineReader(audit, directory, source);
	for (const symbol of ["hk00700", "usAAPL", "sh000300", "sh510300", "002979", "../../"]) {
		assert.equal(await reader.readPublished(symbol, day), undefined);
	}
	assert.equal(await reader.readPublished(code, "not-a-date"), undefined);
	assert.equal(await reader.readPublished(code, day, AbortSignal.abort()), undefined);
	await mkdir(join(directory, code));
	await writeFile(join(directory, code, filename(previous)), body(previous));
	assert.equal((await reader.readPublished(code, previous))?.evidenceThrough, previous);
	assert.equal(calls, 0);
	assert.equal((await reader.readPublished(code, day))?.evidenceThrough, previous);
	assert.equal(await reader.readPublished("sz002881", day), undefined);
	assert.equal(calls, 1);
	assert.deepEqual(await readdir(directory), [code]);
	assert.match(JSON.stringify(events), /unavailable/);
	assert.doesNotMatch(JSON.stringify(events), /private|token/);
	assert.equal((await createBaselineReader(null, directory, null).readPublished(code, day))?.evidenceThrough, previous);
});

test("索引中的文件已移走时尝试次新版本，云盘超时仍返回本地有效报告", async t => {
	const { directory, events, audit } = await fixture(t);
	const drive = createDriveSource(async ([flag, id]) => {
		if (flag === "--baseline-index") return JSON.stringify([
			{ id: "gone", name: filename(day) }, { id: "older", name: filename(previous) },
		]);
		if (id === "gone") throw new Error("file moved");
		return body(previous);
	});
	const first = await createBaselineReader(audit, directory, drive).readPublished(code, day);
	assert.equal(first?.evidenceThrough, previous);
	const slow = createDriveSource(async (_args, signal) => {
		await delay(2000, undefined, { signal });
		return "[]";
	});
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	t.mock.method(AbortSignal, "timeout", () => timeout(20));
	assert.deepEqual(await createBaselineReader(audit, directory, slow).readPublished(code, day), first);
	assert.match(JSON.stringify(events.at(-1)), /"status":"timeout"/);
});

test("共用请求的一个订阅者取消不打断其他人，全部取消后终止下载且不落盘", async t => {
	const { directory } = await fixture(t);
	let stopped = false;
	const source = createDriveSource(async ([flag], signal) => {
		if (flag === "--baseline-index") return JSON.stringify([{ id: "id", name: filename(day) }]);
		signal.addEventListener("abort", () => { stopped = true; });
		await delay(20, undefined, { signal });
		return body(day);
	});
	const reader = createBaselineReader(null, directory, source);
	const cancel = new AbortController();
	const abandoned = reader.readPublished(code, day, cancel.signal);
	const kept = reader.readPublished(code, day);
	cancel.abort();
	assert.equal(await abandoned, undefined);
	assert.equal((await kept)?.code, "sz002979");
	assert.equal(stopped, false);
	const other = join(directory, "other");
	const another = createBaselineReader(null, other, source);
	const last = new AbortController();
	const pending = another.readPublished(code, day, last.signal);
	await delay(0);
	last.abort();
	assert.equal(await pending, undefined);
	assert.equal(stopped, true);
	await assert.rejects(readdir(other), { code: "ENOENT" });
});

test("内层计划只下载已核定的主标的，云端摘要通过 B 行参与证据校验", async t => {
	const { directory } = await fixture(t);
	const previousConfig = CFG.westock;
	t.after(() => { CFG.westock = previousConfig; });
	CFG.westock = { executable: "shi-offline-westock" };
	const ids: string[] = [];
	const source = createDriveSource(async ([flag, id]) => {
		if (flag === "--baseline-index") return JSON.stringify([
			{ id: "main", name: filename(day) }, { id: "peer", name: filename(day, "002881.SZ") },
		]);
		ids.push(id);
		return body(day);
	});
	const turn = createShiExtension({
		scope: "test", text: "sz002979 贵不贵，参考 sz002881", time: Date.parse(day), noteDirectory: directory,
	}, createBaselineReader(null, directory, source), null);
	type Tool = { name: string; execute(id: string, args: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
	const tools = new Map<string, Tool>();
	turn.factory({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
	const plan = tools.get("tunmeng_plan")!;
	const params = { kind: "decision", time: "current", codes: ["sz002979"], benchmarks: ["sz002881"], scenes: ["valuation"] };
	assert.ok((await plan.execute("0", { ...params, codes: ["sz000001"] })).isError);
	assert.deepEqual(ids, []);
	const output = await plan.execute("1", params);
	assert.deepEqual(ids, ["main"]);
	assert.match(output.content[0].text, /\| B1\.1 \| sz002979/);
	assert.doesNotMatch(output.content[0].text, /内部原文|VALUATION_BASELINE/);
	const submitted = await tools.get("tunmeng_submit")!.execute("2", { structured: {
		facts: [{ row: "B1.1", field: "合理价值区间" }], gaps: ["行情未取得。"],
	} });
	assert.ok(!submitted.isError, submitted.content[0].text);
	assert.match(turn.finish().text, /sz002979.*合理价值区间/);
	assert.doesNotMatch(turn.finish().text, /已发布内部基线|WeStock/i);
});
