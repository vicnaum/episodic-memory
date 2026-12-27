export declare function indexConversations(limitToProject?: string, maxConversations?: number, concurrency?: number, noSummaries?: boolean, sessionId?: string, pause?: () => Promise<void>): Promise<void>;
export declare function indexSession(sessionId: string, concurrency?: number, noSummaries?: boolean, pause?: () => Promise<void>): Promise<void>;
export declare function indexUnprocessed(concurrency?: number, noSummaries?: boolean, pause?: () => Promise<void>): Promise<void>;
