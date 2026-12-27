import type { ConversationExchange } from './types.js';
export declare const ERROR_MARKER = "__ERRORED__";
export declare function formatErrorSentinel(error: unknown): string;
export declare function isErroredSentinel(content: string): boolean;
export declare function hasRealSummary(file: string): boolean;
export declare function shouldQueueForSummary(file: string): boolean;
export declare class SummaryBatch {
    private root;
    private pause;
    stopped: boolean;
    calls: number;
    private running;
    constructor(root: string, pause?: () => Promise<void>);
    /** A transcript that must not be summarized: not looked at again until it changes. */
    exclude(source: string): void;
    write(source: string, exchanges: ConversationExchange[]): Promise<boolean>;
}
