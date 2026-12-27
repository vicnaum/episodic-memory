import Database from 'better-sqlite3';
import { ConversationExchange } from './types.js';
/** The same text in forked, resumed or copied sessions has the same hash; search shows it once. */
export declare function textHash(user: string, assistant: string): string;
export declare const VECTOR_TABLE = "CREATE VIRTUAL TABLE IF NOT EXISTS vec_exchanges USING vec0(\n  id TEXT PRIMARY KEY,\n  embedding FLOAT[384]\n)";
export declare function migrateSchema(db: Database.Database): void;
/**
 * Earlier versions created `tool_calls` with a plain
 * `FOREIGN KEY (exchange_id) REFERENCES exchanges(id)`.
 * Without ON DELETE CASCADE, deleting an exchange that had tool calls
 * raised SQLITE_CONSTRAINT_FOREIGNKEY (#81), and orphans accumulated.
 *
 * This migration:
 *   1. Detects the legacy schema by inspecting sqlite_master.sql.
 *   2. Drops orphaned tool_calls rows.
 *   3. Recreates the table with ON DELETE CASCADE and copies surviving rows.
 */
export declare function migrateToolCallsCascade(db: Database.Database): void;
export declare function initDatabase(): Database.Database;
/**
 * Store an exchange with its search index entries.
 *
 * `embeddings` is what generateExchangeEmbeddings returns: the start vector and one vector per
 * continuation piece, or only the start vector. The latter is complete when the text is short or already
 * has its pieces (from a copy of this exchange); otherwise the exchange is stamped
 * START_ONLY_EMBEDDING_VERSION and the embedding migration adds the pieces later.
 */
export declare function insertExchange(db: Database.Database, exchange: ConversationExchange, embeddings: number[] | number[][], toolNames?: string[]): void;
export declare function getAllExchanges(db: Database.Database): Array<{
    id: string;
    archivePath: string;
}>;
export declare function getFileLastIndexed(db: Database.Database, archivePath: string): number | null;
export declare function deleteExchange(db: Database.Database, id: string): void;
