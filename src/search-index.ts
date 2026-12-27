/**
 * The search index next to the exchanges table:
 *
 *   vec_exchanges     one start vector per exchange (first START_CHARS chars)
 *   search_texts      one row per different text (exchanges.text_hash)
 *   text_pieces       maps continuation pieces to their text
 *   vec_text_pieces   one vector per continuation piece (src/pieces.ts)
 *   texts_fts         FTS5 keyword index over the full user + assistant text
 *
 * Forked, resumed and copied sessions repeat the same exchanges, so pieces and
 * keywords belong to the text and not to the exchange: they are computed and
 * stored once, and a search finds every exchange with that text through its hash.
 *
 * An older database does not have these tables. Opening it changes nothing; only
 * `index --upgrade-search` creates and fills them (src/embedding-migration.ts).
 * Until then search and sync work as before. A new database has them from the start.
 *
 * The keyword index is contentless (content=''), so it stores only the index,
 * not a second copy of the text, and contentless_delete=1 lets rows be deleted by key.
 *
 * sqlite-vec and FTS5 want integer rowids; better-sqlite3 binds plain JS
 * numbers as REAL, so every rowid below is passed as a BigInt.
 */
import Database from 'better-sqlite3';

export const PIECE_VECTOR_TABLE = `CREATE VIRTUAL TABLE IF NOT EXISTS vec_text_pieces USING vec0(
  embedding FLOAT[384]
)`;

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/** True once the piece and keyword tables exist, so that new exchanges are added to them. */
export function searchIndexOn(db: Database.Database): boolean {
  return hasTable(db, 'search_state');
}

/** True once every text is in the keyword index. Before that a keyword search would miss older texts. */
export function keywordsComplete(db: Database.Database): boolean {
  return searchIndexOn(db) && db.prepare(`SELECT 1 FROM search_state WHERE name = 'keywords'`).get() !== undefined;
}

export function markKeywordsComplete(db: Database.Database): void {
  db.prepare(`INSERT OR IGNORE INTO search_state (name) VALUES ('keywords')`).run();
}

/** Create the index tables. Safe to repeat. */
export function createSearchTables(db: Database.Database): void {
  // One at a time and before the tables: each reads every exchange, and others wait to write meanwhile.
  // The first has everything a search filters by. A common word is in most texts, and reading their full rows takes seconds.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_text_filters
    ON exchanges(text_hash, is_sidechain, project, timestamp, session_id, git_branch)`);
  // Without this one, every look for stale rows reads the whole table.
  db.exec('CREATE INDEX IF NOT EXISTS idx_embedding_version ON exchanges(embedding_version)');
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_texts (
        key INTEGER PRIMARY KEY,
        text_hash TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS text_pieces (
        piece_id INTEGER PRIMARY KEY,
        text_key INTEGER NOT NULL,
        piece_index INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_text_pieces_text ON text_pieces(text_key);
      ${PIECE_VECTOR_TABLE};
      CREATE VIRTUAL TABLE IF NOT EXISTS texts_fts USING fts5(
        body,
        content = '',
        contentless_delete = 1,
        tokenize = 'porter unicode61'
      );
      CREATE TABLE IF NOT EXISTS search_state (name TEXT PRIMARY KEY);
    `);
  }).immediate();
}

export function vectorBlob(vector: number[]): Buffer {
  return Buffer.from(new Float32Array(vector).buffer);
}

function textKey(db: Database.Database, hash: string): bigint | undefined {
  const row = db.prepare('SELECT key FROM search_texts WHERE text_hash = ?').get(hash) as { key: number } | undefined;
  return row && BigInt(row.key);
}

export function hasPieces(db: Database.Database, hash: string): boolean {
  return db.prepare(`SELECT 1 FROM search_texts t JOIN text_pieces p ON p.text_key = t.key
    WHERE t.text_hash = ? LIMIT 1`).get(hash) !== undefined;
}

/** Add a text to the keyword index, unless it is there. */
export function addText(db: Database.Database, hash: string, userMessage: string, assistantMessage: string): bigint {
  const known = textKey(db, hash);
  if (known !== undefined) return known;
  const key = BigInt(db.prepare('INSERT INTO search_texts (text_hash) VALUES (?)').run(hash).lastInsertRowid);
  db.prepare('INSERT INTO texts_fts (rowid, body) VALUES (?, ?)').run(key, `${userMessage}\n${assistantMessage}`);
  return key;
}

/** Store the continuation pieces of a text, in piece order, unless it has them. */
export function addPieces(db: Database.Database, key: bigint, vectors: Array<number[] | Buffer>): void {
  if (db.prepare('SELECT 1 FROM text_pieces WHERE text_key = ? LIMIT 1').get(key)) return;
  const piece = db.prepare('INSERT INTO text_pieces (text_key, piece_index) VALUES (?, ?)');
  const store = db.prepare('INSERT INTO vec_text_pieces (rowid, embedding) VALUES (?, ?)');
  vectors.forEach((vector, i) => {
    const { lastInsertRowid } = piece.run(key, i + 1);
    store.run(BigInt(lastInsertRowid), Buffer.isBuffer(vector) ? vector : vectorBlob(vector));
  });
}

/** Remove a text's pieces and keywords, unless an exchange still has this text. */
export function dropUnusedText(db: Database.Database, hash: string | null | undefined): void {
  if (!hash || db.prepare('SELECT 1 FROM exchanges WHERE text_hash = ? LIMIT 1').get(hash)) return;
  const key = textKey(db, hash);
  if (key === undefined) return;
  const drop = db.prepare('DELETE FROM vec_text_pieces WHERE rowid = ?');
  for (const { piece_id } of db.prepare('SELECT piece_id FROM text_pieces WHERE text_key = ?')
    .all(key) as { piece_id: number }[]) drop.run(BigInt(piece_id));
  db.prepare('DELETE FROM text_pieces WHERE text_key = ?').run(key);
  db.prepare('DELETE FROM texts_fts WHERE rowid = ?').run(key);
  db.prepare('DELETE FROM search_texts WHERE key = ?').run(key);
}

/**
 * Turn free text into a safe FTS5 query: its words, each quoted, joined by OR.
 * Quoting keeps FTS5 syntax in user input (AND, NOT, NEAR, quotes, *, ^, -,
 * column filters) from being parsed as operators. Single characters are
 * dropped. Returns null when nothing searchable is left.
 */
export function ftsQuery(query: string, maxTerms = 32): string | null {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(w => w.length > 1);
  const unique = [...new Set(words)].slice(0, maxTerms);
  return unique.length > 0 ? unique.map(w => `"${w}"`).join(' OR ') : null;
}
