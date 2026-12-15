import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectConsultRuns, startConsultRun } from "../src/core/consult-runs.ts";

test("Log collection recovers abandoned runs and expires completed archives while preserving live runs", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "shi-consult-runs-"));
	const previous = process.env.SHI_WORKSPACE_DIR;
	process.env.SHI_WORKSPACE_DIR = workspace;
	try {
		const live = startConsultRun("feishu");
		const completed = startConsultRun("cli");
		assert.ok(live && completed);
		completed.setOutcome("answered");
		completed.finish("delivered");
		completed.finish("failed");
		const moduleUrl = new URL("../src/core/consult-runs.ts", import.meta.url).href;
		const orphan = execFileSync(process.execPath, ["--input-type=module", "-e",
			`import { startConsultRun } from ${JSON.stringify(moduleUrl)}; console.log(startConsultRun('sdk').id);`,
		], { encoding: "utf8", timeout: 5000 }).trim();
		const runs = join(workspace, "runs");
		const archive = join(workspace, "archive");
		await mkdir(join(runs, "other-data"));
		assert.deepEqual(collectConsultRuns(), { recovered: 0, removed: 0, failed: [] });
		assert.deepEqual(collectConsultRuns(Date.now() + 31 * 24 * 3600_000), { recovered: 1, removed: 1, failed: [] });
		assert.deepEqual((await readdir(runs)).sort(), [live.id, "other-data"].sort());
		assert.deepEqual(await readdir(archive), [orphan]);
		const recovered = JSON.parse(await readFile(join(archive, orphan, "summary.json"), "utf8"));
		assert.equal(recovered.consultation, "interrupted");
		assert.equal(recovered.delivery, "not_attempted");
		assert.match(await readFile(join(archive, orphan, "audit.jsonl"), "utf8"), /"event":"started"/);
	} finally {
		if (previous === undefined) delete process.env.SHI_WORKSPACE_DIR; else process.env.SHI_WORKSPACE_DIR = previous;
		await rm(workspace, { recursive: true, force: true });
	}
});
