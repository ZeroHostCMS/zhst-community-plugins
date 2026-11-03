import { z } from 'zod';
import { MAX_AMOUNT_MINOR, MAX_CSV_BYTES } from './model.js';

export class ChapterError extends Error {
	constructor(
		public readonly code: string,
		message: string,
	) {
		super(message);
		this.name = 'ChapterError';
	}
}

const text = (max: number) => z.string().trim().max(max);
const requiredText = (max: number, message = 'Không được để trống.') => text(max).min(1, message);
const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const revision = z.string().min(1).max(2048);
const date = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/)
	.refine((value) => {
		const parsed = new Date(`${value}T00:00:00.000Z`);
		return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
	}, 'Enter a real calendar date (YYYY-MM-DD).');

export const memberStatusSchema = z.enum(['active', 'paused']);
export const fundKindSchema = z.enum(['in', 'out']);
export const approvalStatusSchema = z.enum(['pending', 'approved']);
export const documentTypeSchema = z.enum(['decision', 'resolution', 'circular', 'report', 'ledger']);

export const memberSchema = z.strictObject({
	code: requiredText(64, 'Mã hội viên là bắt buộc.'),
	fullName: requiredText(200, 'Họ tên là bắt buộc.'),
	birthYear: z.number().int().min(1900).max(2200).nullable(),
	address: text(1000),
	phone: text(32),
	cccd: text(32),
	status: memberStatusSchema,
});

export const listMembersSchema = z.strictObject({
	search: text(200).optional(),
	status: memberStatusSchema.optional(),
	cursor: z.string().min(1).max(2048).optional(),
});

export const importMembersSchema = z.strictObject({
	csv: z.string().min(1).max(MAX_CSV_BYTES).refine(
		(value) => new TextEncoder().encode(value).byteLength <= MAX_CSV_BYTES,
		'CSV files must not exceed 4 MB.',
	),
	dryRun: z.boolean().optional(),
});

export const fundSaveSchema = z.strictObject({
	id: uuid,
	revision: revision.nullable(),
	date,
	kind: fundKindSchema,
	category: requiredText(120),
	description: text(2000),
	amountMinor: z.number().int().min(1).max(MAX_AMOUNT_MINOR),
	documentRef: text(200),
});

export const fundListSchema = z.strictObject({
	year: z.number().int().min(1900).max(2200).optional(),
	month: z.number().int().min(1).max(12).optional(),
	kind: fundKindSchema.optional(),
	category: text(120).optional(),
	status: approvalStatusSchema.optional(),
	cursor: z.string().min(1).max(2048).optional(),
});

export const fundApproveSchema = z.strictObject({ id: uuid, revision });

export const documentSaveSchema = z.strictObject({
	id: uuid,
	revision: revision.nullable(),
	number: requiredText(64),
	title: requiredText(300),
	type: documentTypeSchema,
	date,
	signer: text(200),
	fileUrl: text(2000),
	fileName: text(300),
	isPublic: z.boolean(),
});

export const documentListSchema = z.strictObject({
	search: text(200).optional(),
	type: documentTypeSchema.optional(),
	year: z.number().int().min(1900).max(2200).optional(),
	cursor: z.string().min(1).max(2048).optional(),
});

const auditFields = {
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
	createdBy: z.string().min(1),
	updatedBy: z.string().min(1),
};
const metadataFields = { schemaVersion: z.literal(1), ...auditFields };

export const memberRecordSchema = memberSchema.extend({
	...metadataFields,
	nameKey: z.string(),
	codeKey: z.string(),
	searchKey: z.string(),
});

export const fundRecordSchema = z.strictObject({
	...metadataFields,
	date,
	kind: fundKindSchema,
	category: requiredText(120),
	description: text(2000),
	amountMinor: z.number().int().min(1).max(MAX_AMOUNT_MINOR),
	documentRef: text(200),
	status: approvalStatusSchema,
	approvedAt: z.iso.datetime().optional(),
	approvedBy: z.string().min(1).optional(),
	monthKey: z.string(),
	approvedAmountMinor: z.number().int().min(0).max(MAX_AMOUNT_MINOR),
});

export const documentRecordSchema = z.strictObject({
	...metadataFields,
	number: requiredText(64),
	title: requiredText(300),
	type: documentTypeSchema,
	date,
	signer: text(200),
	fileUrl: text(2000),
	fileName: text(300),
	isPublic: z.boolean(),
	titleKey: z.string(),
});

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
	const result = schema.safeParse(input);
	if (!result.success) {
		const issue = result.error.issues[0];
		const field = issue?.path.length ? `${issue.path.join('.')}: ` : '';
		throw new ChapterError('INVALID_INPUT', `${field}${issue?.message ?? 'Invalid input.'}`);
	}
	return result.data;
}

const CSV_DELIMITERS = [',', ';', '\t'] as const;

function firstLines(input: string, limit = 20): string[] {
	const lines: string[] = [];
	for (const line of input.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)) {
		if (line.trim() === '') continue;
		lines.push(line);
		if (lines.length === limit) break;
	}
	return lines;
}

/**
 * Excel writes comma-separated CSV in en-US locales but semicolon-separated CSV
 * in many Vietnamese locales (and tab-separated in "Unicode Text" exports).
 * Detect the separator from the header line so those files import correctly.
 */
export function detectCsvDelimiter(input: string): string {
	const counts = new Map<string, number>(CSV_DELIMITERS.map((delimiter) => [delimiter, 0]));
	// A title preamble may not contain the separator at all, so sample several
	// leading rows and let the actual header/data rows decide.
	for (const line of firstLines(input)) {
		let quoted = false;
		for (let index = 0; index < line.length; index += 1) {
			const char = line[index];
			if (char === '"') {
				if (quoted && line[index + 1] === '"') {
					index += 1;
					continue;
				}
				quoted = !quoted;
				continue;
			}
			if (quoted) continue;
			if (counts.has(char)) counts.set(char, counts.get(char)! + 1);
		}
	}
	let selected = ',';
	let best = 0;
	for (const delimiter of [',', ';', '\t']) {
		const count = counts.get(delimiter) ?? 0;
		if (count > best) {
			selected = delimiter;
			best = count;
		}
	}
	return selected;
}

/** Normalise a CSV header cell for alias matching: case, diacritics, spacing and punctuation. */
export function normalizeCsvHeader(value: string): string {
	return value
		.replace(/^\uFEFF/, '')
		.normalize('NFKC')
		.toLowerCase()
		.replace(/đ/g, 'd')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

// Keys are normalised by `normalizeCsvHeader`, so common spreadsheet headings such as
// "Mã hội viên" and "Họ và tên" keep working alongside the exported "Mã HV"/"Họ tên".
const MEMBER_COLUMN_ALIASES: Record<string, string> = {
	'ma hv': 'code',
	mahv: 'code',
	'ma hoi vien': 'code',
	'ma so hoi vien': 'code',
	'ma the': 'code',
	'ma the hoi vien': 'code',
	'so the': 'code',
	'so hoi vien': 'code',
	ma: 'code',
	code: 'code',
	'member code': 'code',
	'member id': 'code',
	membercode: 'code',
	memberid: 'code',
	'ho ten': 'fullName',
	'ho va ten': 'fullName',
	hoten: 'fullName',
	'hova ten': 'fullName',
	ten: 'fullName',
	'ten hoi vien': 'fullName',
	'ho ten hoi vien': 'fullName',
	'ho va ten hoi vien': 'fullName',
	name: 'fullName',
	'full name': 'fullName',
	fullname: 'fullName',
	'member name': 'fullName',
	'nam sinh': 'birthYear',
	namsinh: 'birthYear',
	'ngay sinh': 'birthYear',
	'nam sinh duong lich': 'birthYear',
	birthyear: 'birthYear',
	'birth year': 'birthYear',
	year: 'birthYear',
	'dia chi': 'address',
	diachi: 'address',
	'dia chi thuong tru': 'address',
	'noi o': 'address',
	'noi o hien tai': 'address',
	'noi cu tru': 'address',
	address: 'address',
	sdt: 'phone',
	'so dt': 'phone',
	'so dien thoai': 'phone',
	'dien thoai': 'phone',
	phone: 'phone',
	mobile: 'phone',
	tel: 'phone',
	cccd: 'cccd',
	'so cccd': 'cccd',
	cmnd: 'cccd',
	'so cmnd': 'cccd',
	'can cuoc': 'cccd',
	'can cuoc cong dan': 'cccd',
	'cccd cmnd': 'cccd',
	'id number': 'cccd',
	'trang thai': 'status',
	trangthai: 'status',
	'tinh trang': 'status',
	status: 'status',
};

/** Map a raw header row to canonical member columns; unknown columns become an empty string. */
export function resolveMemberHeader(cells: string[]): string[] {
	return cells.map((cell) => MEMBER_COLUMN_ALIASES[normalizeCsvHeader(cell)] ?? '');
}

/** Some Excel exports place a title or blank rows above the real header; scan a bounded preamble. */
export function findMemberHeaderRow(rows: string[][]): number {
	for (let index = 0; index < Math.min(rows.length, 20); index += 1) {
		const columns = resolveMemberHeader(rows[index]!);
		if (columns.includes('code') && columns.includes('fullName')) return index;
	}
	return -1;
}

/**
 * Minimal RFC 4180-ish CSV reader: quoted fields, escaped quotes, CRLF,
 * a leading UTF-8 BOM, and auto-detected comma/semicolon/tab separators.
 * Returns rows of cells without a header decision.
 */
export function parseCsv(input: string, delimiter = detectCsvDelimiter(input)): string[][] {
	const text = input.replace(/^\uFEFF/, '');
	const rows: string[][] = [];
	let row: string[] = [];
	let field = '';
	let quoted = false;
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (quoted) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index += 2;
					continue;
				}
				quoted = false;
				index += 1;
				continue;
			}
			field += char;
			index += 1;
			continue;
		}
		if (char === '"' && field === '') {
			quoted = true;
			index += 1;
			continue;
		}
		if (char === delimiter) {
			row.push(field);
			field = '';
			index += 1;
			continue;
		}
		if (char === '\r' && text[index + 1] === '\n') {
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
			index += 2;
			continue;
		}
		if (char === '\n' || char === '\r') {
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
			index += 1;
			continue;
		}
		field += char;
		index += 1;
	}
	if (field !== '' || row.length > 0) {
		row.push(field);
		rows.push(row);
	}
	return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

function csvCell(value: string, spreadsheetSafe: boolean): string {
	// Spreadsheet apps can ignore leading whitespace/control characters before a formula.
	const literal = spreadsheetSafe && (/^[\s\u0000-\u001f\u007f-\u009f]*[=+@-]/u.test(value) || value.startsWith("'"))
		? `'${value}`
		: value;
	return /[",\r\n]/.test(literal) ? `"${literal.replace(/"/g, '""')}"` : literal;
}

export function toCsv(rows: string[][], options: { spreadsheetSafe?: boolean } = {}): string {
	return rows.map((row) => row.map((cell) => csvCell(cell, options.spreadsheetSafe === true)).join(',')).join('\r\n');
}
