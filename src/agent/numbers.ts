/** Numeric provenance for read-only rewrites: source values, rounding, and explicit arithmetic.
 * This checks provenance and arithmetic, not the economic meaning of a model's assumptions.
 */
interface Span { start: number; end: number }
interface NumericSpan extends Span { value: number; digits: number; raw: string }
export interface NumberViolation extends Span { kind: "equation" | "literal" | "date" | "identifier"; expected?: number; actual?: number }
export interface NumberReview { valid: boolean; unsupported: NumberViolation[]; calculations: number }

const numeric = /[+＋−－-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:e[+-]?\d+)?/gi;
const plainNumber = /^(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;
const datePattern = /20\d{2}(?:-\d{2}-\d{2}|年\d{1,2}月\d{1,2}日)/g;
const identifierPattern = /(?<![a-z\d])(?:(?:sh|sz|bj)\d{6}|\d{6}\.(?:sh|sz|bj))(?![a-z\d])/gi;
const timestampPattern = /\b20\d{2}(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\b/g;
const clockPattern = /\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g;
const calculationIdentifierPattern = /\bcalc_[a-f0-9]{8}_[1-9]\d*\b/g;
const canonicalIdentifier = (text: string) => text.includes(".") ? text.toUpperCase() : `${text.slice(2)}.${text.slice(0, 2).toUpperCase()}`;
const scales = new Set([0, 1, 10, 100, 1000, 10000, 100000000]);

function spans(text: string): NumericSpan[] {
	const listLabels = [...text.matchAll(/^[ \t]*(?:#{1,6}[ \t]+)?\*{0,2}\d+(?:[.)](?!\d)|[、）])[ \t]*/gm)];
	const references = [...text.matchAll(/(?:第\s*\d+\s*[条点节项份段轮章]|(?:证据|来源)\s*\d+\s*[｜|:：])/g)];
	const typed = [...text.matchAll(identifierPattern), ...text.matchAll(datePattern), ...text.matchAll(timestampPattern), ...text.matchAll(clockPattern), ...text.matchAll(calculationIdentifierPattern)];
	return [...text.matchAll(numeric)].flatMap(match => {
		let start = match.index, raw = match[0];
		if ([...listLabels, ...references, ...typed].some(label => start >= label.index && start < label.index + label[0].length)) return [];
		// In dates and subtraction, the hyphen is not part of the following literal.
		if (raw.startsWith("-") && /\d/.test(text[start - 1] ?? "")) { start++; raw = raw.slice(1); }
		return [{ start, end: match.index + match[0].length, raw,
			value: Number(raw.replaceAll(",", "").replace(/[−－]/g, "-").replace("＋", "+")), digits: raw.split(".")[1]?.replace(/e.*/i, "").length ?? 0 }];
	});
}

function rounded(value: number, target: NumericSpan): boolean {
	if (value === target.value) return true;
	// Do not turn 0.62 into 1, or a small amount into zero, under the guise of rounding.
	if (target.raw.replace(/^[+＋−－-]|[.,]/g, "").replace(/^0+/, "").length < 2) return false;
	const factor = 10 ** Math.min(target.digits, 8);
	return Math.abs(Math.round(value * factor) / factor - target.value) < 1e-9;
}

/** Bounded recursive descent, with no eval, identifiers, properties, or functions. */
function arithmetic(expression: string, grounded: (value: number) => boolean): number | undefined {
	const source = expression.replaceAll("（", "(").replaceAll("）", ")").replace(/[×x]/g, "*")
		.replace(/[÷／]/g, "/").replace(/[−－]/g, "-").replaceAll("＋", "+").replaceAll("％", "%").replaceAll(",", "").replace(/\s/g, "");
	const tokens = source.match(/(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?|[()+*/%\-]/gi) ?? [];
	if (!tokens.length || tokens.length > 64 || tokens.join("") !== source) return;
	let position = 0, depth = 0, anchored = false;
	const finite = (value: number) => { if (!Number.isFinite(value) || Math.abs(value) > 1e16) throw new Error("range"); return value; };
	const primary = (): number => {
		if (++depth > 12) throw new Error("depth");
		let value: number;
		const token = tokens[position++];
		if (token === "(" ) { value = sum(); if (tokens[position++] !== ")") throw new Error("parenthesis"); }
		else if (token === "+" || token === "-") value = (token === "-" ? -1 : 1) * primary();
		else {
			if (!token || !plainNumber.test(token)) throw new Error("literal");
			value = Number(token);
			const bound = grounded(value);
			if (!bound && !scales.has(value)) throw new Error("ungrounded");
			anchored ||= bound;
		}
		if (tokens[position] === "%") { position++; value /= 100; }
		depth--;
		return finite(value);
	};
	const product = (): number => {
		let value = primary();
		while (tokens[position] === "*" || tokens[position] === "/") {
			const op = tokens[position++], right = primary();
			value = finite(op === "*" ? value * right : value / right);
		}
		return value;
	};
	const sum = (): number => {
		let value = product();
		while (tokens[position] === "+" || tokens[position] === "-") {
			const op = tokens[position++], right = product();
			value = finite(op === "+" ? value + right : value - right);
		}
		return value;
	};
	try {
		const value = sum();
		return position === tokens.length && anchored ? value : undefined;
	} catch { return; }
}

export function calculateGroundedExpression(expression: string, inputs: string): number | undefined {
	const known = new Set(spans(inputs).map(item => Math.abs(item.value)));
	return arithmetic(expression, value => known.has(value));
}

export function reviewReplyNumbers(answer: string, evidence: string, options: { equationsOnly?: boolean; supplied?: string } = {}): NumberReview {
	const known = spans(evidence).map(item => item.value);
	const arithmeticKnown = [...known];
	// Calendar/clock components may be displayed, but are never financial arithmetic inputs.
	for (const match of evidence.matchAll(datePattern)) known.push(...match[0].split(/\D+/).filter(Boolean).map(Number));
	for (const match of evidence.matchAll(clockPattern)) known.push(...match[0].split(":").map(Number));
	// Quote tools also return compact timestamps such as 20261201133424. Their
	// human-readable calendar/time components retain the same provenance.
	for (const match of evidence.matchAll(/\b(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])([01]\d|2[0-3])([0-5]\d)([0-5]\d)\b/g))
		known.push(...match.slice(1).map(Number));
	const unsupported: NumberViolation[] = [], verified: Span[] = [];
	const supplied = spans(options.supplied ?? "").map(item => item.value);
	let calculations = 0;
	// Units go after the result; e.g. (90.33-76.5)/90.33 ≈ 15.31%.
	const equations = /(?:=|＝|≈|≃|→|约等于)\s*([+＋−－-]?(?:\d+(?:\.\d+)?|\.\d+))(\s*[%％])?/g;
	for (const match of answer.matchAll(equations)) {
		if (calculations >= 24) break;
		const before = answer.slice(answer.lastIndexOf("\n", match.index - 1) + 1, match.index);
		const rawExpression = before.match(/[()（）\d., \t+＋−－\-×x*÷/／%％]+$/)?.[0] ?? "";
		const start = match.index - rawExpression.length;
		let expression = rawExpression.trim();
		const prefix = before.slice(0, before.length - rawExpression.length);
		if (!prefix.trim()) expression = expression.replace(/^[-*]\s+/, "");
		else expression = expression.replace(/^[)）]+\s*/, "");
		if (!/[+＋−－\-×x*÷/／%％]/.test(expression)) continue;
		const literal = (input: number) => arithmeticKnown.some(item => Math.abs(item) === input) || supplied.some(item => Math.abs(item) === input);
		if (options.equationsOnly && arithmetic(expression, () => true) === undefined) continue;
		const value = arithmetic(expression, options.equationsOnly ? () => true : literal);
		const result = spans(match[1])[0];
		if (!result) continue;
		const expected = value === undefined ? [] : match[2] ? [value, value * 100] : [value];
		const factor = 10 ** Math.min(result.digits, 8);
		const supported = expected.find(item => Math.abs(item - result.value) <= 0.500001 / factor);
		const range = { start, end: match.index + match[0].length };
		if (supported === undefined) { unsupported.push({ ...range, kind: "equation", expected: value, actual: result.value }); continue; }
		verified.push(range); known.push(result.value, supported); arithmeticKnown.push(result.value, supported); calculations++;
	}
	if (options.equationsOnly) return { valid: !unsupported.length, unsupported, calculations };
	const identifiers = new Set([...evidence.matchAll(identifierPattern), ...(options.supplied ?? "").matchAll(identifierPattern)].map(match => canonicalIdentifier(match[0])));
	for (const match of answer.matchAll(identifierPattern)) if (!identifiers.has(canonicalIdentifier(match[0])))
		unsupported.push({ start: match.index, end: match.index + match[0].length, kind: "identifier" });
	for (const item of spans(answer)) {
		if (verified.some(range => item.start >= range.start && item.end <= range.end)) continue;
		const decrease = /(?:低|下降|下滑|下修|下调|减少|跌幅|跌|降|减)[^。！？!?；;\n]{0,10}$/.test(answer.slice(Math.max(0, item.start - 16), item.start));
		const magnitude = item.value >= 0 && /^\s*[%％]/.test(answer.slice(item.end)) && decrease;
		if (![...known, ...supplied].some(value => rounded(value, item) || magnitude && value < 0 && rounded(-value, item))) unsupported.push({ ...item, kind: "literal", actual: item.value });
	}
	const dates = new Set([...evidence.matchAll(datePattern)].map(match => match[0].replace(/年|月/g, "-").replace("日", "").split("-").map((s, i) => i ? s.padStart(2, "0") : s).join("-")));
	for (const match of evidence.matchAll(/\b(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\b/g))
		dates.add(`${match[1]}-${match[2]}-${match[3]}`);
	for (const match of answer.matchAll(datePattern)) {
		const date = match[0].replace(/年|月/g, "-").replace("日", "").split("-").map((s, i) => i ? s.padStart(2, "0") : s).join("-");
		if (!dates.has(date)) unsupported.push({ start: match.index, end: match.index + match[0].length, kind: "date" });
	}
	return { valid: !unsupported.length, unsupported, calculations };
}
