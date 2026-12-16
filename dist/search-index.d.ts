/**
 * The search index next to the exchanges table:
 *
 *   vec_exchanges          one start vector per exchange (first START_CHARS chars)
 *   exchange_pieces        maps continuation pieces to their exchange
 *   vec_pieces             one vector per continuation piece (src/pieces.ts)
 *   exchange_search_keys   a stable integer key per exchange, for the keyword index
 *   exchanges_fts          FTS5 keyword index over the full user + assistant text
 *
 * The keyword index is contentless (content=''), so it stores only the index,
 * not a second copy of the text, and contentless_delete=1 lets rows be deleted
 * by key. It is keyed by exchange_search_keys and not by the exchanges rowid:
 * that rowid changes on every INSERT OR REPLACE and may change on VACUUM.
 *
 * sqlite-vec and FTS5 want integer rowids; better-sqlite3 binds plain JS
 * numbers as REAL, so every rowid below is passed as a BigInt.
 */
import Database from 'better-sqlite3';
/** Create the index tables if they are missing. Safe to call on every open. */
export declare function ensureSearchTables(db: Database.Database): void;
/** Remove an exchange's continuation pieces and their vectors. */
export declare function deleteContinuationPieces(db: Database.Database, exchangeId: string): void;
/** Replace an exchange's continuation pieces with these vectors, in piece order. */
export declare function replaceContinuationPieces(db: Database.Database, exchangeId: string, vectors: number[][]): void;
/** The text an exchange is keyword-indexed as. */
export declare function keywordText(userMessage: string, assistantMessage: string): string;
/** Index (or re-index) an exchange's text for keyword search. */
export declare function replaceKeywordEntry(db: Database.Database, exchangeId: string, text: string): void;
/** Remove an exchange from the keyword index. */
export declare function deleteKeywordEntry(db: Database.Database, exchangeId: string): void;
/** Remove every index entry of an exchange: start vector, pieces, keyword entry. */
export declare function deleteSearchEntries(db: Database.Database, exchangeId: string): void;
/**
 * Add every exchange that is missing from the keyword index, in transactions
 * of `chunk` rows. Needs no model, so it covers a whole existing database in
 * seconds on the first run after an upgrade. Returns the number added.
 */
export declare function backfillKeywordIndex(db: Database.Database, chunk?: number): number;
/**
 * Turn free text into a safe FTS5 query: its words, each quoted, joined by OR.
 * Quoting keeps FTS5 syntax in user input (AND, NOT, NEAR, quotes, *, ^, -,
 * column filters) from being parsed as operators. Single characters are
 * dropped. Returns null when nothing searchable is left.
 */
export declare function ftsQuery(query: string, maxTerms?: number): string | null;
