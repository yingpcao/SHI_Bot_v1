export function splitReply(text: string, size: number): string[] {
	const parts: string[] = [];
	let cur = "";
	for (const line of text.split("\n")) {
		if (line.length > size) {
			if (cur.trim()) parts.push(cur);
			cur = "";
			let rest = line;
			while (rest.length > size) {
				let end = size;
				if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--;
				parts.push(rest.slice(0, end));
				rest = rest.slice(end);
			}
			cur = rest + "\n";
			continue;
		}
		if (cur && cur.length + line.length + 1 > size) {
			parts.push(cur);
			cur = "";
		}
		cur += `${line}\n`;
	}
	if (cur.trim()) parts.push(cur);
	return parts;
}
