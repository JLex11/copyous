import { Database } from 'bun:sqlite';
import hljs from 'highlight.js/lib/common';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import type { ItemType, Tag } from '../src/lib/common/constants.js';
import type { Language, LinkMetadata, Metadata } from '../src/lib/database/database.js';
import type {
	SearchSnippet,
	UpdateableProperty,
	WorkerEntryDto,
	WorkerOp,
	WorkerRequest,
	WorkerRequestMap,
	WorkerResponse,
} from '../src/lib/misc/bunWorkerProtocol.js';
import { buildSearchSnippet, matchesLanguage, parseSearchQuery } from '../src/lib/misc/searchParser.js';
import { applyTheme } from './themeMap.js';

const DATABASE_VERSION = 4;

const ALLOWED_UPDATE_COLUMNS = new Set<UpdateableProperty>([
	'type',
	'content',
	'pinned',
	'tag',
	'datetime',
	'metadata',
	'title',
]);

interface RawRow {
	id: number;
	type: string;
	content: string;
	pinned: number;
	tag: string | null;
	datetime: string;
	metadata: string | null;
	title: string | null;
}

const availableLanguages: Language[] = hljs
	.listLanguages()
	.map((id) => ({
		id,
		name: hljs.getLanguage(id)?.name ?? id,
	}))
	.sort((a, b) => a.name.localeCompare(b.name));

let db: Database | null = null;

function formatLanguage(id: string): Language {
	const name = hljs.getLanguage(id)?.name ?? id;
	return { id, name: id.length < name.length - 3 ? id.charAt(0) + id.slice(1) : name };
}

function rowToDto(row: RawRow): WorkerEntryDto {
	let metadata: Metadata | null = null;
	if (row.metadata) {
		try {
			const parsed = JSON.parse(row.metadata) as object | null;
			if (parsed) metadata = parsed as Metadata;
		} catch {
			// Ignore malformed metadata JSON
		}
	}

	return {
		id: row.id,
		type: row.type as ItemType,
		content: row.content,
		pinned: Boolean(row.pinned),
		tag: (row.tag as Tag | null) ?? null,
		datetime: row.datetime,
		metadata,
		title: row.title ?? '',
	};
}

function requireDb(): Database {
	if (!db) throw new Error('Database is not initialized');
	return db;
}

function getEntries(): WorkerEntryDto[] {
	const database = requireDb();
	const rows = database
		.query<RawRow, []>(
			'SELECT id, type, content, pinned, tag, datetime, metadata, title FROM clipboard ORDER BY datetime DESC',
		)
		.all();
	return rows.map(rowToDto);
}

function selectConflict(type: ItemType, content: string): number | null {
	const database = requireDb();
	const row = database
		.query<{ id: number }, [string, string]>('SELECT id FROM clipboard WHERE type = ? AND content = ? LIMIT 1')
		.get(type, content);
	return row ? row.id : null;
}

function initDb(path: string | null): { entries: WorkerEntryDto[] } {
	if (db) {
		db.close();
		db = null;
	}

	if (path !== null) {
		mkdirSync(dirname(path), { recursive: true });
	}

	const database = new Database(path ?? ':memory:', { create: true });
	db = database;
	database.run('PRAGMA busy_timeout = 5000;');

	const existingTables = database
		.query<{ count: number }, []>("SELECT COUNT(*) as count FROM sqlite_master WHERE type = 'table'")
		.get();
	if ((existingTables?.count ?? 0) === 0) {
		database.run('PRAGMA auto_vacuum = INCREMENTAL;');
	}

	database.run(`
		CREATE TABLE IF NOT EXISTS 'clipboard_version' (
			'id'      integer PRIMARY KEY CHECK (id = 1),
			'version' integer
		);
	`);

	const versionRow = database.query<{ version: number }, []>('SELECT version FROM clipboard_version LIMIT 1').get();
	let version = 0;
	if (versionRow) {
		version = versionRow.version;
	} else {
		database.run('INSERT OR IGNORE INTO clipboard_version (id, version) VALUES (1, 0);');
	}

	// Backup legacy libgda database before enabling WAL or migrating backslashes
	const alreadyBackedUp = path !== null && existsSync(`${path}.bak-gda`);
	if (version === 2 && path !== null && existsSync(path) && !alreadyBackedUp) {
		copyFileSync(path, `${path}.bak-gda`);
	}

	database.run('PRAGMA journal_mode = WAL;');
	database.run('PRAGMA synchronous = NORMAL;');

	switch (version) {
		case 0: {
			database.run(`
				CREATE TABLE IF NOT EXISTS 'clipboard' (
					'id'       integer   NOT NULL UNIQUE PRIMARY KEY AUTOINCREMENT,
					'type'     text      NOT NULL,
					'content'  text      NOT NULL,
					'pinned'   boolean   NOT NULL,
					'tag'      text,
					'datetime' timestamp NOT NULL,
					'metadata' text,
					UNIQUE ('type', 'content')
				);
			`);
		}
		/* falls through */
		case 1: {
			try {
				database.run("ALTER TABLE 'clipboard' ADD COLUMN 'title' text;");
			} catch {
				// Column may already exist
			}
		}
		/* falls through */
		case 2: {
			if (alreadyBackedUp) break;

			const rows = database
				.query<{ id: number; type: string; content: string }, [string]>(
					'SELECT id, type, content FROM clipboard WHERE instr(content, ?) > 0',
				)
				.all('\\\\');

			if (rows.length > 0) {
				const findConflict = database.query<{ id: number }, [string, string, number]>(
					'SELECT id FROM clipboard WHERE type = ? AND content = ? AND id != ? LIMIT 1',
				);
				const deleteRow = database.query<void, [number]>('DELETE FROM clipboard WHERE id = ?');
				const updateRow = database.query<void, [string, number]>(
					'UPDATE clipboard SET content = ? WHERE id = ?',
				);

				const migrate = database.transaction(() => {
					for (const row of rows) {
						const unescaped = row.content.replace(/\\\\/g, '\\');
						if (unescaped === row.content) continue;
						const conflict = findConflict.get(row.type, unescaped, row.id);
						if (conflict) {
							deleteRow.run(row.id);
						} else {
							updateRow.run(unescaped, row.id);
						}
					}
				});
				migrate();
			}
		}
		/* falls through */
		case 3: {
			database.run(`
				CREATE VIRTUAL TABLE IF NOT EXISTS clipboard_fts USING fts5(
					content,
					title,
					metadata,
					content='clipboard',
					content_rowid='id',
					tokenize='trigram case_sensitive 0'
				);
				CREATE TRIGGER IF NOT EXISTS clipboard_ai AFTER INSERT ON clipboard BEGIN
					INSERT INTO clipboard_fts(rowid, content, title, metadata)
					VALUES (new.id, new.content, COALESCE(new.title, ''), COALESCE(new.metadata, ''));
				END;
				CREATE TRIGGER IF NOT EXISTS clipboard_ad AFTER DELETE ON clipboard BEGIN
					INSERT INTO clipboard_fts(clipboard_fts, rowid, content, title, metadata)
					VALUES ('delete', old.id, old.content, COALESCE(old.title, ''), COALESCE(old.metadata, ''));
				END;
				CREATE TRIGGER IF NOT EXISTS clipboard_au AFTER UPDATE ON clipboard BEGIN
					INSERT INTO clipboard_fts(clipboard_fts, rowid, content, title, metadata)
					VALUES ('delete', old.id, old.content, COALESCE(old.title, ''), COALESCE(old.metadata, ''));
					INSERT INTO clipboard_fts(rowid, content, title, metadata)
					VALUES (new.id, new.content, COALESCE(new.title, ''), COALESCE(new.metadata, ''));
				END;
				INSERT INTO clipboard_fts(clipboard_fts) VALUES('rebuild');
			`);
		}
	}

	if (version !== DATABASE_VERSION) {
		database.query('UPDATE clipboard_version SET version = ? WHERE id = 1').run(DATABASE_VERSION);
	}

	return { entries: getEntries() };
}

function insertEntry(params: WorkerRequestMap['db.insert']['params']): WorkerRequestMap['db.insert']['result'] {
	const database = requireDb();
	const metadataJson = params.metadata ? JSON.stringify(params.metadata) : null;
	const stmt = database.query<{ id: number }, [string, string, number, string, string | null]>(
		'INSERT INTO clipboard (type, content, pinned, datetime, metadata) VALUES (?, ?, ?, ?, ?) RETURNING id',
	);
	const row = stmt.get(params.type, params.content, 0, params.datetime, metadataJson);
	if (!row) return { entry: null };

	return {
		entry: {
			id: row.id,
			type: params.type,
			content: params.content,
			pinned: false,
			tag: null,
			datetime: params.datetime,
			metadata: params.metadata,
			title: '',
		},
	};
}

function updateProperty(
	params: WorkerRequestMap['db.updateProperty']['params'],
): WorkerRequestMap['db.updateProperty']['result'] {
	const database = requireDb();
	const { id, property, value } = params;
	if (!ALLOWED_UPDATE_COLUMNS.has(property)) {
		throw new Error(`Invalid update column: ${property}`);
	}

	let sqlValue: string | number | null;
	if (property === 'pinned') {
		sqlValue = value ? 1 : 0;
	} else if (property === 'metadata') {
		sqlValue = value === null ? null : JSON.stringify(value);
	} else if (property === 'tag') {
		sqlValue = value === '' ? null : ((value as string | null) ?? null);
	} else {
		sqlValue = (value as string | null) ?? null;
	}

	try {
		database.query(`UPDATE clipboard SET "${property}" = ? WHERE id = ?`).run(sqlValue, id);
		return { conflictId: -1 };
	} catch (err) {
		const message = String(err);
		if (message.includes('UNIQUE') && (property === 'type' || property === 'content')) {
			const current = database
				.query<{ type: ItemType; content: string }, [number]>(
					'SELECT type, content FROM clipboard WHERE id = ? LIMIT 1',
				)
				.get(id);
			if (current) {
				const checkType = property === 'type' ? (sqlValue as ItemType) : current.type;
				const checkContent = property === 'content' ? (sqlValue as string) : current.content;
				const conflictId = selectConflict(checkType, checkContent);
				return { conflictId: conflictId ?? -1 };
			}
		}
		throw err;
	}
}

function deleteOldest(
	params: WorkerRequestMap['db.deleteOldest']['params'],
): WorkerRequestMap['db.deleteOldest']['result'] {
	const database = requireDb();
	const { offset, olderThanMinutes } = params;

	let rows: { id: number }[];
	if (olderThanMinutes > 0) {
		rows = database
			.query<{ id: number }, [number, string]>(
				`DELETE FROM clipboard WHERE id IN (
					SELECT id FROM (
						SELECT id FROM clipboard WHERE NOT (pinned = 1 OR tag IS NOT NULL)
						ORDER BY datetime DESC LIMIT -1 OFFSET ?
					)
					UNION
					SELECT id FROM clipboard WHERE NOT (pinned = 1 OR tag IS NOT NULL)
						AND datetime < datetime('now', ?)
				) RETURNING id`,
			)
			.all(offset, `-${olderThanMinutes} minutes`);
	} else {
		rows = database
			.query<{ id: number }, [number]>(
				`DELETE FROM clipboard WHERE id IN (
					SELECT id FROM clipboard WHERE NOT (pinned = 1 OR tag IS NOT NULL)
					ORDER BY datetime DESC LIMIT -1 OFFSET ?
				) RETURNING id`,
			)
			.all(offset);
	}

	if (rows.length > 0) {
		database.run('PRAGMA incremental_vacuum(64);');
	}

	return { deleted: rows.map((r) => r.id) };
}

function clearDb(params: WorkerRequestMap['db.clear']['params']): WorkerRequestMap['db.clear']['result'] {
	const database = requireDb();
	const rows = params.keepPinnedAndTagged
		? database
				.query<{ id: number }, []>(
					'DELETE FROM clipboard WHERE NOT (pinned = 1 OR tag IS NOT NULL) RETURNING id',
				)
				.all()
		: database.query<{ id: number }, []>('DELETE FROM clipboard RETURNING id').all();

	if (rows.length > 0) {
		database.run('PRAGMA incremental_vacuum(64);');
	}

	return { deleted: rows.map((r) => r.id) };
}

function getSearchableTexts(type: string, content: string, title: string, metadata: Metadata | null): string[] {
	if (type === 'Image') {
		return title ? [title] : [];
	}

	const texts: string[] = [content];
	if (title) texts.push(title);

	if (type === 'Link' && metadata) {
		const linkMeta = metadata as Partial<LinkMetadata>;
		if (linkMeta.title) texts.push(linkMeta.title);
		if (linkMeta.description) texts.push(linkMeta.description);
	}

	return texts;
}

function searchEntries(params: WorkerRequestMap['db.search']['params']): WorkerRequestMap['db.search']['result'] {
	const database = requireDb();
	const parsed = parseSearchQuery(params.query);
	const empty: WorkerRequestMap['db.search']['result'] = { ids: [], snippets: {} };

	const pinned = params.pinned || parsed.pinned;
	const excludePinned = params.excludePinned || parsed.excludePinned;
	if (pinned && excludePinned) return empty;

	if (params.tag !== null && parsed.tag !== null && params.tag !== parsed.tag) return empty;
	const tag = params.tag ?? parsed.tag;
	const excludeTagged = params.excludeTagged || parsed.excludeTagged;
	if (tag !== null && excludeTagged) return empty;

	if (params.type !== null && parsed.type !== null && params.type !== parsed.type) return empty;
	let type = params.type ?? parsed.type;
	if (parsed.lang !== null) {
		if (type !== null && type !== 'Code') return empty;
		type = 'Code';
	}

	const clauses: string[] = [];
	const bindings: (string | number)[] = [];

	if (pinned) {
		clauses.push('c.pinned = 1');
	} else if (excludePinned) {
		clauses.push('c.pinned = 0');
	}

	if (tag !== null) {
		clauses.push('c.tag = ?');
		bindings.push(tag);
	} else if (excludeTagged) {
		clauses.push('c.tag IS NULL');
	}

	if (type !== null) {
		clauses.push('c.type = ?');
		bindings.push(type);
	}

	for (const term of parsed.terms) {
		if (term.length >= 3) {
			const phrase = `"${term.replaceAll('"', '""')}"`;
			const contentTitleExpr = `{content title} : ${phrase}`;
			clauses.push(
				`(
					(c.type = 'Link' AND c.id IN (SELECT rowid FROM clipboard_fts WHERE clipboard_fts MATCH ?))
					OR (c.type = 'Image' AND c.id IN (SELECT rowid FROM clipboard_fts WHERE title MATCH ?))
					OR (c.type NOT IN ('Link', 'Image') AND c.id IN (SELECT rowid FROM clipboard_fts WHERE clipboard_fts MATCH ?))
				)`,
			);
			bindings.push(phrase, phrase, contentTitleExpr);
		} else if (term.length > 0) {
			clauses.push(
				`(
					(c.type != 'Image' AND (
						instr(lower(c.content), lower(?)) > 0
						OR instr(lower(COALESCE(c.title, '')), lower(?)) > 0
						OR (c.type = 'Link' AND instr(lower(COALESCE(c.metadata, '')), lower(?)) > 0)
					))
					OR (c.type = 'Image' AND instr(lower(COALESCE(c.title, '')), lower(?)) > 0)
				)`,
			);
			bindings.push(term, term, term, term);
		}
	}

	const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
	const needsRowData = parsed.lang !== null || parsed.regexes.length > 0 || parsed.hasTextCriteria;

	if (!needsRowData) {
		const rows = database
			.query<{ id: number }, (string | number)[]>(
				`SELECT c.id FROM clipboard c ${whereSql} ORDER BY c.datetime DESC`,
			)
			.all(...bindings);
		return { ids: rows.map((r) => r.id), snippets: {} };
	}

	const compiledRegexes = parsed.regexes.map((r) => new RegExp(r.pattern, r.flags));
	const rows = database
		.query<
			{ id: number; type: string; content: string; title: string | null; metadata: string | null },
			(string | number)[]
		>(`SELECT c.id, c.type, c.content, c.title, c.metadata FROM clipboard c ${whereSql} ORDER BY c.datetime DESC`)
		.all(...bindings);

	const ids: number[] = [];
	const snippets: Record<number, SearchSnippet> = {};

	for (const row of rows) {
		let metadata: Metadata | null = null;
		if (row.metadata) {
			try {
				const parsedMeta = JSON.parse(row.metadata) as object | null;
				if (parsedMeta) metadata = parsedMeta as Metadata;
			} catch {
				// Ignore malformed metadata JSON
			}
		}

		if (parsed.lang !== null && !matchesLanguage(metadata, parsed.lang)) {
			continue;
		}

		if (compiledRegexes.length > 0) {
			const texts = getSearchableTexts(row.type, row.content, row.title ?? '', metadata);
			const allMatch = compiledRegexes.every((re) => texts.some((t) => re.test(t)));
			if (!allMatch) continue;
		}

		ids.push(row.id);

		if (parsed.hasTextCriteria && (row.type === 'Text' || row.type === 'Code')) {
			const snippet = buildSearchSnippet(row.content, parsed);
			if (snippet) snippets[row.id] = snippet;
		}
	}

	return { ids, snippets };
}

function detectLanguage(code: string): Language | null {
	const n = Math.max(1, code.length / 100);
	const result = hljs.highlightAuto(code);
	if (result.language && result.relevance / n >= 3) {
		return formatLanguage(result.language);
	}
	return null;
}

function highlightCode(code: string, language: string | null, light: boolean) {
	const lang = language && hljs.getLanguage(language) != null ? language : null;
	const result = lang ? hljs.highlight(code, { language: lang }) : hljs.highlightAuto(code);
	const markup = applyTheme(light, result.value);
	const detectedLanguage = !lang && result.language ? formatLanguage(result.language) : null;
	return { markup, language: detectedLanguage };
}

function dispatch(req: WorkerRequest): unknown {
	switch (req.op as WorkerOp) {
		case 'ping':
			return { ok: true };
		case 'db.init':
			return initDb((req.params as WorkerRequestMap['db.init']['params']).path);
		case 'db.entries':
			return { entries: getEntries() };
		case 'db.selectConflict': {
			const p = req.params as WorkerRequestMap['db.selectConflict']['params'];
			return { id: selectConflict(p.type, p.content) };
		}
		case 'db.insert':
			return insertEntry(req.params as WorkerRequestMap['db.insert']['params']);
		case 'db.updateProperty':
			return updateProperty(req.params as WorkerRequestMap['db.updateProperty']['params']);
		case 'db.delete': {
			const p = req.params as WorkerRequestMap['db.delete']['params'];
			const res = requireDb().query('DELETE FROM clipboard WHERE id = ?').run(p.id);
			return { deleted: res.changes > 0 };
		}
		case 'db.deleteOldest':
			return deleteOldest(req.params as WorkerRequestMap['db.deleteOldest']['params']);
		case 'db.clear':
			return clearDb(req.params as WorkerRequestMap['db.clear']['params']);
		case 'db.close':
			if (db) {
				db.close();
				db = null;
			}
			return { ok: true };
		case 'db.search':
			return searchEntries(req.params as WorkerRequestMap['db.search']['params']);
		case 'hljs.detect': {
			const p = req.params as WorkerRequestMap['hljs.detect']['params'];
			return { language: detectLanguage(p.code) };
		}
		case 'hljs.highlight': {
			const p = req.params as WorkerRequestMap['hljs.highlight']['params'];
			return highlightCode(p.code, p.language, p.light);
		}
		case 'hljs.listLanguages':
			return { languages: availableLanguages };
		default:
			throw new Error(`Unknown op: ${String(req.op)}`);
	}
}

function writeMessage(msg: WorkerResponse): void {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleLine(line: string): void {
	if (!line.trim()) return;
	let req: WorkerRequest;
	try {
		req = JSON.parse(line) as WorkerRequest;
	} catch (err) {
		writeMessage({ id: -1, ok: false, error: `Invalid JSON: ${String(err)}` });
		return;
	}

	try {
		const result = dispatch(req);
		writeMessage({ id: req.id, ok: true, result });
	} catch (err) {
		writeMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
	}
}

async function main(): Promise<void> {
	writeMessage({ id: 0, event: 'ready', languages: availableLanguages });

	const reader = Bun.stdin.stream().getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			let newlineIndex = buffer.indexOf('\n');
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex);
				buffer = buffer.slice(newlineIndex + 1);
				handleLine(line);
				newlineIndex = buffer.indexOf('\n');
			}
		}

		buffer += decoder.decode();
		if (buffer.trim()) {
			handleLine(buffer);
		}
	} finally {
		if (db) {
			db.close();
			db = null;
		}
	}
}

main().catch((err) => {
	process.stderr.write(`${String(err)}\n`);
	process.exit(1);
});
