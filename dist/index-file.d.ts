import type { ConversationExchange } from './types.js';
import type Database from 'better-sqlite3';
type Embed = typeof import('./embeddings.js').generateExchangeEmbeddings;
/** The vectors an exchange still needs: a copy of a known text brings its own start vector, never the pieces again. */
export declare function embedExchange(db: Database.Database, exchange: ConversationExchange, embed: Embed): Promise<{
    exchange: ConversationExchange;
    names: string[] | undefined;
    vectors: number[] | number[][];
}>;
export declare function indexFile(db: Database.Database, file: string, exchanges: ConversationExchange[], append: boolean, embed: Embed, pause?: () => Promise<void>): Promise<{
    indexed: number;
    skipped: number;
}>;
export {};
