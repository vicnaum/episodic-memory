/**
 * One-time clean-up of an older database: removes stored tool inputs and results (they stay in the
 * archived transcripts), computes the text hash search groups copies by, packs the vectors, and gives the
 * space back.
 * Safe to repeat. The caller holds the sync lock and the migration lock.
 */
export declare function compactDatabase(): void;
