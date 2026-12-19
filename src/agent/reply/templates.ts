import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ROOT } from "../../core/config.ts";

const directory = join(ROOT, "prompts", "reply");
const profile = Type.Object({
	template: Type.String({ pattern: "^[a-z][a-z0-9_-]*\\.md$" }),
	targetChars: Type.Integer({ minimum: 30, maximum: 4000 }),
	maxKeyReasons: Type.Integer({ minimum: 1, maximum: 10 }),
	maxVisibleFacts: Type.Integer({ minimum: 0, maximum: 30 }),
	maxVisibleGaps: Type.Integer({ minimum: 1, maximum: 8 }),
	evidenceDisplay: Type.Union([Type.Literal("inline"), Type.Literal("summary"), Type.Literal("full")]),
	showStance: Type.Boolean(),
	headings: Type.Record(Type.String(), Type.String({ maxLength: 40 })),
}, { additionalProperties: false });
const configuration = Type.Object({
	default: Type.Union([Type.Literal("brief"), Type.Literal("deep")]),
	profiles: Type.Object({ brief: profile, deep: profile, direct: profile, followup: profile, change: profile, history: profile, movement: profile }, { additionalProperties: false }),
}, { additionalProperties: false });
export type ReplyMode = keyof Static<typeof configuration>["profiles"];
export type ReplyProfile = Static<typeof profile> & { mode: ReplyMode };

function markdown(dir: string, name: string) {
	const text = readFileSync(join(dir, name), "utf8").trim();
	if (!text || text.length > 8000) throw new Error(`请检查回复模板 ${name} 的内容与篇幅。`);
	return text;
}

// Take one consistent snapshot for the model, the optional repair, and the renderer.
export function loadReplyTemplates(dir = directory) {
	const config: unknown = JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8").replace(/^\uFEFF/, ""));
	if (!Value.Check(configuration, config)) throw new Error("请检查 prompts/reply/profiles.json 的回复配置。");
	const style = markdown(dir, "style.md");
	const instructions = new Map(Object.values(config.profiles).map(p => [p.template, markdown(dir, p.template)]));
	return {
		...config, style,
		guide(p: ReplyProfile) {
			return [instructions.get(p.template),
				`本轮正文约 ${p.targetChars} 字，核心理由最多 ${p.maxKeyReasons} 条，额外缺口最多 ${p.maxVisibleGaps} 条。按用户篇幅要求调整。`,
				p.mode === "brief" ? `正文精选约 ${p.maxVisibleFacts} 个数据。只用 {{1}}（值）、{{指标1}}（名称和值）、{{日期1}}（时点）引用本条 evidence。例「报价快照 {{1}} 仍低于{{指标2}}。」时点取自对应数据行，避免单独引用 time 和 date 字段。` : "",
				p.showStance ? "" : "本轮省略 stance。",
			].filter(Boolean).join("\n");
		},
	};
}
export type ReplyTemplates = ReturnType<typeof loadReplyTemplates>;
