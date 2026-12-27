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
export declare const PIECE_VECTOR_TABLE = "CREATE VIRTUAL TABLE IF NOT EXISTS vec_text_pieces USING vec0(\n  embedding FLOAT[384]\n)";
/** True once the piece and keyword tables exist, so that new exchanges are added to them. */
export declare function searchIndexOn(db: Database.Database): boolean;
/** True once every text is in the keyword index. Before that a keyword search would miss older texts. */
export declare function keywordsComplete(db: Database.Database): boolean;
export declare function markKeywordsComplete(db: Database.Database): void;
/** Create the index tables. Safe to repeat. */
export declare function createSearchTables(db: Database.Database): void;
export declare function vectorBlob(vector: number[]): Buffer;
export declare function hasPieces(db: Database.Database, hash: string): boolean;
/** Add a text to the keyword index, unless it is there. */
export declare function addText(db: Database.Database, hash: string, userMessage: string, assistantMessage: string): bigint;
/** Store the continuation pieces of a text, in piece order, unless it has them. */
export declare function addPieces(db: Database.Database, key: bigint, vectors: Array<number[] | Buffer>): void;
/** Remove a text's pieces and keywords, unless an exchange still has this text. */
export declare function dropUnusedText(db: Database.Database, hash: string | null | undefined): void;
/**
 * Turn free text into a safe FTS5 query: its words, each quoted, joined by OR.
 * Quoting keeps FTS5 syntax in user input (AND, NOT, NEAR, quotes, *, ^, -,
 * column filters) from being parsed as operators. Single characters are
 * dropped. Returns null when nothing searchable is left.
 */
export declare function ftsQuery(query: string, maxTerms?: number): string | null;
