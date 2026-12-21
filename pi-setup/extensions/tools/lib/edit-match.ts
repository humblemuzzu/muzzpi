export interface EditPair {
	oldText: string;
	newText: string;
}

interface IndentStyle {
	char: "\t" | " ";
	unit: number;
}

function leadingWhitespace(line: string): string {
	let i = 0;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	return line.slice(0, i);
}

function countUniqueExact(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let at = haystack.indexOf(needle);
	while (at >= 0) {
		count++;
		if (count > 1) return count;
		at = haystack.indexOf(needle, at + needle.length);
	}
	return count;
}

function commonIndent(lines: string[]): string {
	let common: string | undefined;
	for (const line of lines) {
		if (!line.trim()) continue;
		const ws = leadingWhitespace(line);
		if (common === undefined) {
			common = ws;
		} else {
			let k = 0;
			while (k < common.length && k < ws.length && common[k] === ws[k]) k++;
			common = common.slice(0, k);
		}
	}
	return common ?? "";
}

function detectIndentStyle(lines: string[]): IndentStyle {
	let tabs = 0;
	const spaceDeltas: number[] = [];
	let prevSpaces: number | undefined;
	for (const line of lines) {
		if (!line.trim()) continue;
		const ws = leadingWhitespace(line);
		if (ws.includes("\t")) tabs++;
		else if (ws.length > 0) {
			if (prevSpaces !== undefined && ws.length !== prevSpaces) {
				const d = Math.abs(ws.length - prevSpaces);
				if (d >= 2 && d <= 8) spaceDeltas.push(d);
			}
			prevSpaces = ws.length;
		}
	}
	if (tabs > 0) return { char: "\t", unit: 1 };
	if (spaceDeltas.length > 0) {
		const min = Math.min(...spaceDeltas);
		return { char: " ", unit: min === 4 ? 4 : 2 };
	}
	return { char: " ", unit: 2 };
}

function indentLevel(ws: string, style: IndentStyle): number {
	if (!ws) return 0;
	if (style.char === "\t") {
		let level = 0;
		let spaces = 0;
		for (const ch of ws) {
			if (ch === "\t") level++;
			else spaces++;
		}
		return level + spaces / 2;
	}
	let cols = 0;
	for (const ch of ws) cols += ch === "\t" ? style.unit : 1;
	return cols / style.unit;
}

function indentOrderMatches(aLines: string[], bLines: string[], aStyle: IndentStyle, bStyle: IndentStyle): boolean {
	const aLevels: number[] = [];
	const bLevels: number[] = [];
	for (let i = 0; i < aLines.length; i++) {
		if (!aLines[i]!.trim()) continue;
		aLevels.push(indentLevel(leadingWhitespace(aLines[i]!), aStyle));
		bLevels.push(indentLevel(leadingWhitespace(bLines[i]!), bStyle));
	}
	for (let i = 1; i < aLevels.length; i++) {
		const da = Math.sign(aLevels[i]! - aLevels[i - 1]!);
		const db = Math.sign(bLevels[i]! - bLevels[i - 1]!);
		if (da !== db) return false;
	}
	return true;
}

function reindentNewLines(newLines: string[], oldBase: string, fileBase: string, oldStyle?: IndentStyle, fileStyle?: IndentStyle): string[] {
	return newLines.map((line) => {
		if (!line.trim()) return "";
		const rel = oldBase && line.startsWith(oldBase) ? line.slice(oldBase.length) : line;
		if (oldStyle && fileStyle && (oldStyle.char !== fileStyle.char || oldStyle.unit !== fileStyle.unit)) {
			const relWs = leadingWhitespace(rel);
			const body = rel.slice(relWs.length);
			const lvl = indentLevel(relWs, oldStyle);
			const converted = fileStyle.char === "\t"
				? "\t".repeat(Math.max(0, Math.round(lvl)))
				: " ".repeat(Math.max(0, Math.round(lvl * fileStyle.unit)));
			return `${fileBase}${converted}${body}`;
		}
		return `${fileBase}${rel}`;
	});
}

function resolveOneEdit(edit: EditPair, fileLF: string, fileLines: string[]): { edit: EditPair; fuzzy: boolean } {
	const oldLF = edit.oldText.replace(/\r\n/g, "\n");
	const newLF = edit.newText.replace(/\r\n/g, "\n");
	if (!oldLF || fileLF.includes(oldLF)) return { edit, fuzzy: false };

	const trailingNl = oldLF.endsWith("\n");
	const newTrailingNl = newLF.endsWith("\n");
	const oldCore = trailingNl ? oldLF.slice(0, -1) : oldLF;
	const newCore = newTrailingNl ? newLF.slice(0, -1) : newLF;
	const oldLines = oldCore.split("\n");
	const newLines = newCore.split("\n");

	if (oldLines.every((l) => !l.trim())) return { edit, fuzzy: false };
	if (oldLines.length > fileLines.length) return { edit, fuzzy: false };

	const tryUniqueWindow = (matches: number[], reindent: (windowLines: string[]) => string[]): { edit: EditPair; fuzzy: boolean } | undefined => {
		if (matches.length !== 1) return undefined;
		const start = matches[0]!;
		const windowLines = fileLines.slice(start, start + oldLines.length);
		const matchedOld = windowLines.join("\n") + (trailingNl ? "\n" : "");
		if (countUniqueExact(fileLF, matchedOld) !== 1) return undefined;
		const adjustedNew = newLF === "" ? "" : reindent(windowLines).join("\n") + (newTrailingNl ? "\n" : "");
		return { edit: { oldText: matchedOld, newText: adjustedNew }, fuzzy: true };
	};

	// Pass 1: trailing whitespace trimmed per line
	const trimEndHits: number[] = [];
	for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
		let ok = true;
		for (let k = 0; k < oldLines.length; k++) {
			if (fileLines[i + k]!.trimEnd() !== oldLines[k]!.trimEnd()) {
				ok = false;
				break;
			}
		}
		if (ok) {
			trimEndHits.push(i);
			if (trimEndHits.length > 1) break;
		}
	}
	const pass1 = tryUniqueWindow(trimEndHits, () => newLines);
	if (pass1) return pass1;

	// Pass 2: common base indentation shifted (exact relative indent)
	const oldBase = commonIndent(oldLines);
	const oldStripped = oldLines.map((l) => (l.trim() ? l.slice(oldBase.length).trimEnd() : ""));
	const baseShiftHits: number[] = [];
	for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
		const win = fileLines.slice(i, i + oldLines.length);
		const winBase = commonIndent(win);
		let ok = true;
		for (let k = 0; k < oldLines.length; k++) {
			const wLine = win[k]!.trim() ? win[k]!.slice(winBase.length).trimEnd() : "";
			if (wLine !== oldStripped[k]) {
				ok = false;
				break;
			}
		}
		if (ok) {
			baseShiftHits.push(i);
			if (baseShiftHits.length > 1) break;
		}
	}
	const pass2 = tryUniqueWindow(baseShiftHits, (win) => reindentNewLines(newLines, oldBase, commonIndent(win)));
	if (pass2) return pass2;

	// Pass 3: tabs vs spaces equivalence with identical trimmed lines and relative nesting order
	const oldStyle = detectIndentStyle(oldLines);
	const fileStyle = detectIndentStyle(fileLines);
	const trimmedHits: number[] = [];
	for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
		let ok = true;
		for (let k = 0; k < oldLines.length; k++) {
			if (fileLines[i + k]!.trim() !== oldLines[k]!.trim()) {
				ok = false;
				break;
			}
		}
		if (ok) {
			const win = fileLines.slice(i, i + oldLines.length);
			if (indentOrderMatches(oldLines, win, oldStyle, fileStyle)) {
				trimmedHits.push(i);
				if (trimmedHits.length > 1) break;
			}
		}
	}
	const pass3 = tryUniqueWindow(trimmedHits, (win) =>
		reindentNewLines(newLines, oldBase, commonIndent(win), oldStyle, fileStyle),
	);
	if (pass3) return pass3;

	return { edit, fuzzy: false };
}

export function resolveFuzzyEdits(edits: EditPair[], fileLF: string): { edits: EditPair[]; matchedFuzzily: number } {
	const fileLines = fileLF.split("\n");
	let matchedFuzzily = 0;
	const resolved = edits.map((edit) => {
		const res = resolveOneEdit(edit, fileLF, fileLines);
		if (res.fuzzy) matchedFuzzily++;
		return res.edit;
	});
	return { edits: resolved, matchedFuzzily };
}
