import { run } from "../../core/exec.ts";
import { CFG } from "../../core/config.ts";

/** Errors describe a recovery action. They never grant write authority. */
export interface ReadIssue {
	code: "TIME_AMBIGUOUS" | "TIME_UNSUPPORTED" | "TIME_MISMATCH" | "TIME_SOURCE_UNAVAILABLE" | "READ_ARGUMENT_ERROR" | "READ_SOURCE_FAILED" | "READ_EMPTY" | "READ_BUDGET" | "READ_BOUNDARY";
	scope: string;
	message: string;
	retryable: boolean;
	nextAction: "clarify" | "correct_arguments" | "retry_once" | "answer_with_gaps" | "keep_gap" | "require_auth";
	candidates?: { label: string; start: string; end: string }[];
}

export function readIssue(code: ReadIssue["code"], scope: string, message: string, nextAction: ReadIssue["nextAction"], candidates?: ReadIssue["candidates"]): ReadIssue {
	return { code, scope, message, nextAction, retryable: nextAction === "retry_once" || nextAction === "correct_arguments", ...(candidates ? { candidates } : {}) };
}

function issueText(issue: ReadIssue): string {
	return issue.message + (issue.candidates?.length ? "\n" + issue.candidates.map(candidate =>
		`${candidate.label}：${candidate.start}${candidate.end !== candidate.start ? " 至 " + candidate.end : ""}`).join("\n") : "");
}

export function issueResult(issue: ReadIssue) {
	return { content: [{ type: "text" as const, text: issueText(issue) + "\n" + JSON.stringify({ readIssue: issue }) }], details: { readIssue: issue }, isError: true };
}

export type WestockErrorKind =
	| "arguments"
	| "auth"
	| "unsupported"
	| "not_disclosed"
	| "rate_limit"
	| "source"
	| "timeout";

export class WestockReadError extends Error {
	readonly kind: WestockErrorKind;
	readonly authUrl?: string;

	constructor(kind: WestockErrorKind, message: string, authUrl?: string) {
		super(message);
		this.kind = kind;
		this.authUrl = authUrl;
	}

	issue(tool: string) {
		if (this.kind === "arguments") {
			return readIssue("READ_ARGUMENT_ERROR", tool, this.message, "correct_arguments");
		}
		if (this.kind === "not_disclosed" || this.kind === "unsupported") {
			return readIssue("READ_EMPTY", tool, this.message, "keep_gap");
		}
		if (this.kind === "auth") {
			return readIssue("READ_SOURCE_FAILED", tool, this.message, "require_auth");
		}
		return readIssue("READ_SOURCE_FAILED", tool, this.message, "retry_once");
	}
}

interface WestockJsonError {
	success?: boolean;
	error?: string | { code?: string; message?: string };
	message?: string;
	code?: string;
}

function parseJsonFailure(output: string): { code?: string; message: string } | undefined {
	if (!output.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(output) as WestockJsonError;
		if (parsed.success === false || parsed.error) {
			if (typeof parsed.error === "string") {
				return { code: parsed.code, message: parsed.error };
			}
			const code = parsed.error?.code ?? parsed.code;
			const message = parsed.error?.message ?? parsed.message ?? "WeStock 返回结构化错误";
			return { code, message };
		}
	} catch {
		// Output is not JSON; fall through to plain-text diagnostics.
	}
	return undefined;
}

/**
 * Executes the `westock` CLI and normalizes stdout/stderr/JSON/auth failures.
 * Some provider routes print errors to stdout while exiting with status 0.
 */
export async function queryWestock(args: string[], timeoutMs = 25_000): Promise<string> {
	if (!args.length || args.some(arg => !arg || /[\r\n\0]/.test(arg))) {
		throw new WestockReadError("arguments", "WeStock 命令参数无效，包含空参数或控制字符。");
	}

	const result = await run(CFG.westock?.executable || "westock", args, { timeoutMs });
	if (result.timedOut) {
		throw new WestockReadError("timeout", `WeStock 查询超时（>${Math.round(timeoutMs / 1000)}s），可缩小批量或重试一次。`);
	}

	const output = result.out.trim();
	const stderr = result.err.trim();

	// 1. Auth required handshake: AUTH_REQUIRED:<url>
	const authMatch = /AUTH_REQUIRED:(https?:\/\/\S+)/.exec(`${output}\n${stderr}`);
	if (authMatch) {
		throw new WestockReadError(
			"auth",
			"WeStock 尚未鉴权。请在运行 Shi 的本机终端完成 WeStock 鉴权。",
			authMatch[1],
		);
	}

	// 2. Structured JSON error returned by CLI
	const jsonError = parseJsonFailure(output);
	if (jsonError) {
		const combined = `${jsonError.code ?? ""} ${jsonError.message}`.trim();
		return throwClassifiedError(combined, jsonError.code);
	}

	// 3. Plain-text failure patterns (even with exit code 0)
	const failure = /^(?:查询[^\r\n]*失败|错误[：:]|Error:|error:|请求失败|Failed to|未找到[^\r\n]*|不支持[^\r\n]*)/m.exec(output);
	const diagnostic = (
		failure
			? output.slice(failure.index).split(/\r?\n/, 1)[0]
			: stderr || output.split(/\r?\n/, 1)[0]
	).slice(0, 350);

	if (result.code !== 0 || failure) {
		return throwClassifiedError(diagnostic);
	}

	return output;
}

function throwClassifiedError(diagnostic: string, code?: string): never {
	if (/NOT_DISCLOSED|尚未披露|未披露/i.test(`${code ?? ""} ${diagnostic}`)) {
		throw new WestockReadError(
			"not_disclosed",
			`WeStock 该日期数据尚未披露（${diagnostic}）。保留数据缺口，勿用其他日期替代。`,
		);
	}

	if (/KLINE_002|KLINE_003|TECHNICAL_003|不支持|暂不支持|仅支持|not supported/i.test(`${code ?? ""} ${diagnostic}`)) {
		throw new WestockReadError(
			"unsupported",
			`WeStock 能力限制：${diagnostic}。请按市场能力边界调整维度或保留缺口，不要盲目重试。`,
		);
	}

	if (/rate limit|too many requests|限频|频繁|配额|429/i.test(`${code ?? ""} ${diagnostic}`)) {
		throw new WestockReadError(
			"rate_limit",
			`WeStock 触发服务端限频（${diagnostic}）。请减少单批代码数或稍后重试一次。`,
		);
	}

	if (/参数错误|invalid (?:argument|parameter|flag)|unknown (?:flag|command|shorthand)|flag needs an argument|超出.*上限/i.test(diagnostic)) {
		throw new WestockReadError(
			"arguments",
			`WeStock 参数错误：${diagnostic}。请修正代码、日期、周期或复权参数，不要按无行情重试。`,
		);
	}

	throw new WestockReadError(
		"source",
		`WeStock 查询失败${diagnostic ? "：" + diagnostic : "，行情服务未成功返回"}`,
	);
}
