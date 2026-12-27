import type { ConversationExchange } from './types.js';
export declare const ERROR_MARKER = "__ERRORED__";
export declare function formatErrorSentinel(error: unknown): string;
export declare function isErroredSentinel(content: string): boolean;
export declare function hasRealSummary(file: string): boolean;
export declare function shouldQueueForSummary(file: string): boolean;
export declare class SummaryBatch {
    private root;
    stopped: boolean;
    calls: number;
    private running;
    constructor(root: string);
    write(source: string, exchanges: ConversationExchange[]): Promise<boolean>;
}
