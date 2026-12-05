/** A protobuf message as its wire fields: number → every value seen (varints as numbers, length-delimited as bytes). */
export type ProtoFields = ReadonlyMap<number, readonly (number | Uint8Array)[]>;

const EMPTY: ProtoFields = new Map();

function readVarint(buf: Uint8Array, start: number): { value: number; next: number } | undefined {
	let value = 0;
	let shift = 0;
	for (let pos = start; pos < buf.length && shift < 63; shift += 7) {
		const b = buf[pos++] ?? 0;
		value += (b & 0x7f) * 2 ** shift;
		if ((b & 0x80) === 0) return { value, next: pos };
	}
	return undefined;
}

/** Decodes one message level; a malformed tail ends the decode with the fields read so far. */
export function decode(bytes: Uint8Array | undefined): ProtoFields {
	if (!bytes || bytes.length === 0) return EMPTY;
	const out = new Map<number, (number | Uint8Array)[]>();
	let pos = 0;
	while (pos < bytes.length) {
		const tag = readVarint(bytes, pos);
		if (!tag || tag.value < 8) break;
		pos = tag.next;
		const field = Math.floor(tag.value / 8);
		const wire = tag.value % 8;
		let value: number | Uint8Array | undefined;
		if (wire === 0) {
			const v = readVarint(bytes, pos);
			if (!v) break;
			pos = v.next;
			value = v.value;
		} else if (wire === 2) {
			const len = readVarint(bytes, pos);
			if (!len || len.next + len.value > bytes.length) break;
			value = bytes.subarray(len.next, len.next + len.value);
			pos = len.next + len.value;
		} else if (wire === 1) {
			pos += 8;
		} else if (wire === 5) {
			pos += 4;
		} else {
			break;
		}
		if (value === undefined) continue;
		const list = out.get(field);
		if (list) list.push(value);
		else out.set(field, [value]);
	}
	return out;
}

export function num(f: ProtoFields, field: number): number {
	const v = f.get(field)?.[0];
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function bytes(f: ProtoFields, field: number): Uint8Array | undefined {
	const v = f.get(field)?.[0];
	return v instanceof Uint8Array ? v : undefined;
}

export function all(f: ProtoFields, field: number): Uint8Array[] {
	return (f.get(field) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array);
}

export function message(f: ProtoFields, field: number): ProtoFields {
	return decode(bytes(f, field));
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

export function text(f: ProtoFields, field: number): string {
	const b = bytes(f, field);
	return b ? utf8.decode(b).trim() : "";
}

/** A `google.protobuf.Timestamp` as epoch ms; undefined when absent or implausible. */
export function timestamp(f: ProtoFields): number | undefined {
	const seconds = num(f, 1);
	return seconds > 1_000_000_000 ? seconds * 1000 + Math.floor(num(f, 2) / 1_000_000) : undefined;
}

/** A `google.protobuf.Duration` in ms. */
export function duration(f: ProtoFields): number {
	return num(f, 1) * 1000 + Math.floor(num(f, 2) / 1_000_000);
}

/** The string map entries (`map<string,string>` = repeated `{1 key, 2 value}`) of a field. */
export function stringMap(f: ProtoFields, field: number): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of all(f, field)) {
		const e = decode(entry);
		const key = text(e, 1);
		if (key) out.set(key, text(e, 2));
	}
	return out;
}
