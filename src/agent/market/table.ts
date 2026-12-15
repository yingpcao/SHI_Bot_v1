export function parseTable(md: string): Record<string, string>[] {
	const lines = md.split(/\r?\n/).filter((l) => l.trim().startsWith("|"));
	if (lines.length < 2) return [];
	const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
	const head = cells(lines[0]);
	return lines
		.slice(1)
		.filter((l) => !/^\|\s*-{3}/.test(l.trim()))
		.map((l) => Object.fromEntries(cells(l).map((c, i) => [head[i], c])));
}
