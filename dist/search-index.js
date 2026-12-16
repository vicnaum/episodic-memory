/** Create the index tables if they are missing. Safe to call on every open. */
export function ensureSearchTables(db) {
    db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS vec_exchanges USING vec0(
      id TEXT PRIMARY KEY,
      embedding FLOAT[384]
    );
    CREATE TABLE IF NOT EXISTS exchange_pieces (
      piece_id INTEGER PRIMARY KEY,
      exchange_id TEXT NOT NULL,
      piece_index INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exchange_pieces_exchange ON exchange_pieces(exchange_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS vec_pieces USING vec0(
      embedding FLOAT[384]
    );
    CREATE TABLE IF NOT EXISTS exchange_search_keys (
      key INTEGER PRIMARY KEY,
      exchange_id TEXT NOT NULL UNIQUE
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS exchanges_fts USING fts5(
      body,
      content = '',
      contentless_delete = 1,
      tokenize = 'porter unicode61'
    );
  `);
}
function vectorBlob(vector) {
    return Buffer.from(new Float32Array(vector).buffer);
}
/** Remove an exchange's continuation pieces and their vectors. */
export function deleteContinuationPieces(db, exchangeId) {
    const rows = db.prepare('SELECT piece_id FROM exchange_pieces WHERE exchange_id = ?')
        .all(exchangeId);
    if (rows.length === 0)
        return;
    const deleteVector = db.prepare('DELETE FROM vec_pieces WHERE rowid = ?');
    for (const row of rows)
        deleteVector.run(BigInt(row.piece_id));
    db.prepare('DELETE FROM exchange_pieces WHERE exchange_id = ?').run(exchangeId);
}
/** Replace an exchange's continuation pieces with these vectors, in piece order. */
export function replaceContinuationPieces(db, exchangeId, vectors) {
    deleteContinuationPieces(db, exchangeId);
    if (vectors.length === 0)
        return;
    const insertPiece = db.prepare('INSERT INTO exchange_pieces (exchange_id, piece_index) VALUES (?, ?)');
    const insertVector = db.prepare('INSERT INTO vec_pieces (rowid, embedding) VALUES (?, ?)');
    vectors.forEach((vector, i) => {
        const { lastInsertRowid } = insertPiece.run(exchangeId, i + 1);
        insertVector.run(BigInt(lastInsertRowid), vectorBlob(vector));
    });
}
/** The text an exchange is keyword-indexed as. */
export function keywordText(userMessage, assistantMessage) {
    return `${userMessage}\n${assistantMessage}`;
}
/** Index (or re-index) an exchange's text for keyword search. */
export function replaceKeywordEntry(db, exchangeId, text) {
    db.prepare('INSERT INTO exchange_search_keys (exchange_id) VALUES (?) ON CONFLICT(exchange_id) DO NOTHING')
        .run(exchangeId);
    const { key } = db.prepare('SELECT key FROM exchange_search_keys WHERE exchange_id = ?')
        .get(exchangeId);
    db.prepare('DELETE FROM exchanges_fts WHERE rowid = ?').run(BigInt(key));
    db.prepare('INSERT INTO exchanges_fts (rowid, body) VALUES (?, ?)').run(BigInt(key), text);
}
/** Remove an exchange from the keyword index. */
export function deleteKeywordEntry(db, exchangeId) {
    const row = db.prepare('SELECT key FROM exchange_search_keys WHERE exchange_id = ?')
        .get(exchangeId);
    if (!row)
        return;
    db.prepare('DELETE FROM exchanges_fts WHERE rowid = ?').run(BigInt(row.key));
    db.prepare('DELETE FROM exchange_search_keys WHERE key = ?').run(BigInt(row.key));
}
/** Remove every index entry of an exchange: start vector, pieces, keyword entry. */
export function deleteSearchEntries(db, exchangeId) {
    db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run(exchangeId);
    deleteContinuationPieces(db, exchangeId);
    deleteKeywordEntry(db, exchangeId);
}
/**
 * Add every exchange that is missing from the keyword index, in transactions
 * of `chunk` rows. Needs no model, so it covers a whole existing database in
 * seconds on the first run after an upgrade. Returns the number added.
 */
export function backfillKeywordIndex(db, chunk = 1000) {
    const pick = db.prepare(`
    SELECT e.id, e.user_message, e.assistant_message
    FROM exchanges e
    LEFT JOIN exchange_search_keys k ON k.exchange_id = e.id
    WHERE k.key IS NULL
    LIMIT ?
  `);
    let added = 0;
    for (;;) {
        const rows = pick.all(chunk);
        if (rows.length === 0)
            break;
        db.transaction(() => {
            for (const row of rows)
                replaceKeywordEntry(db, row.id, keywordText(row.user_message, row.assistant_message));
        })();
        added += rows.length;
    }
    return added;
}
/**
 * Turn free text into a safe FTS5 query: its words, each quoted, joined by OR.
 * Quoting keeps FTS5 syntax in user input (AND, NOT, NEAR, quotes, *, ^, -,
 * column filters) from being parsed as operators. Single characters are
 * dropped. Returns null when nothing searchable is left.
 */
export function ftsQuery(query, maxTerms = 32) {
    const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(w => w.length > 1);
    const unique = [...new Set(words)].slice(0, maxTerms);
    return unique.length > 0 ? unique.map(w => `"${w}"`).join(' OR ') : null;
}
