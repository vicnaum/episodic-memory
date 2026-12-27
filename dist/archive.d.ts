export declare function copyIfNewer(src: string, dest: string, pause?: () => Promise<void>): Promise<'same' | 'append' | 'replace'>;
