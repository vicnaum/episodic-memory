import type { ConversationExchange } from './types.js';
import type Database from 'better-sqlite3';
type Embed = typeof import('./embeddings.js').generateExchangeEmbedding;
export declare function indexFile(db: Database.Database, file: string, exchanges: ConversationExchange[], append: boolean, embed: Embed, pause?: () => Promise<void>): Promise<{
    indexed: number;
    skipped: number;
}>;
export {};
