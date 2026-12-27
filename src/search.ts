import Database from 'better-sqlite3';
import { initDatabase, textHash } from './db.js';
import { initEmbeddings, generateQueryEmbedding } from './embeddings.js';
import { SearchResult, ConversationExchange, MultiConceptResult } from './types.js';
import { isErroredSentinel } from './summary-sentinel.js';
import { ftsQuery, keywordsComplete, searchIndexOn } from './search-index.js';
import fs from 'fs';
import readline from 'readline';

export interface SearchOptions {
  limit?: number;
  mode?: 'vector' | 'text' | 'both';
  after?: string;  // ISO date string
  before?: string; // ISO date string
  project?: string;     // exact match against e.project
  session_id?: string;  // exact match against e.session_id
  git_branch?: string;  // exact match against e.git_branch
  include_sidechains?: boolean; // include subagent/workflow rows (default true)
}

/**
 * Distance penalty (L2, in the same units as vec.distance) added to a
 * sidechain row's score so that an equally-relevant main-thread exchange
 * ranks ahead of it. Sidechains (subagent and `Workflow` transcripts) carry
 * the substance of orchestrated sessions, so they must stay reachable; this
 * only de-prioritizes them on ties and near-ties, letting a clearly-more-
 * relevant sidechain still outrank a weaker main-thread match. Chosen small:
 * ~0.05 in L2 distance is a few points of cosine similarity for typical
 * normalized embeddings.
 */
const SIDECHAIN_DISTANCE_PENALTY = 0.05;

/**
 * Build the AND-clause and bound-parameter list that constrains a search
 * by the optional time and metadata filters. Bound parameters keep us
 * safe from SQL injection without regex-based input scrubbing.
 */
function buildSearchFilters(options: SearchOptions): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (options.after) {
    parts.push('e.timestamp >= ?');
    params.push(options.after);
  }
  if (options.before) {
    parts.push('e.timestamp <= ?');
    params.push(options.before);
  }
  if (options.project) {
    parts.push('e.project = ?');
    params.push(options.project);
  }
  if (options.session_id) {
    parts.push('e.session_id = ?');
    params.push(options.session_id);
  }
  if (options.git_branch) {
    parts.push('e.git_branch = ?');
    params.push(options.git_branch);
  }
  return {
    sql: parts.length ? `AND ${parts.join(' AND ')}` : '',
    params,
  };
}

/**
 * Escape LIKE wildcards so user input is treated as a literal substring.
 * Callers must use `ESCAPE '\\'` on the LIKE expression.
 */
export function escapeLikePattern(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Split a text-search query into whitespace-separated terms.
 * Multi-word queries match when every term appears somewhere in the exchange
 * (user or assistant message), in any order — not only as one contiguous phrase.
 */
export function tokenizeTextQuery(query: string): string[] {
  return query.trim().split(/\s+/).filter(t => t.length > 0);
}

/**
 * Build the text-match WHERE fragment and bound params for LIKE search.
 * One AND-ed clause per token; each token may hit user_message or assistant_message.
 */
export function buildTextMatchClause(query: string): { sql: string; params: string[] } {
  const tokens = tokenizeTextQuery(query);
  // Empty / whitespace-only: keep previous %% semantics (match all messages).
  const terms = tokens.length > 0 ? tokens : [''];
  const parts: string[] = [];
  const params: string[] = [];
  for (const term of terms) {
    parts.push(
      `(e.user_message LIKE ? ESCAPE '\\' OR e.assistant_message LIKE ? ESCAPE '\\')`
    );
    const pattern = `%${escapeLikePattern(term)}%`;
    params.push(pattern, pattern);
  }
  return { sql: parts.join(' AND '), params };
}

const EXCHANGE_SELECT_COLUMNS = `
        e.id,
        e.project,
        e.timestamp,
        e.user_message,
        e.assistant_message,
        e.archive_path,
        e.line_start,
        e.line_end,
        e.parent_uuid,
        e.is_sidechain,
        e.harness,
        e.session_id,
        e.cwd,
        e.git_branch,
        e.claude_version,
        e.agent_version,
        e.model,
        e.model_provider,
        e.thinking_level,
        e.thinking_disabled,
        e.thinking_triggers`;

function exchangeFromRow(row: any): ConversationExchange {
  return {
    id: row.id,
    project: row.project,
    timestamp: row.timestamp,
    userMessage: row.user_message,
    assistantMessage: row.assistant_message,
    archivePath: row.archive_path,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    parentUuid: row.parent_uuid || undefined,
    isSidechain: Boolean(row.is_sidechain),
    harness: row.harness,
    sessionId: row.session_id || undefined,
    cwd: row.cwd || undefined,
    gitBranch: row.git_branch || undefined,
    claudeVersion: row.claude_version || undefined,
    agentVersion: row.agent_version || undefined,
    model: row.model || undefined,
    modelProvider: row.model_provider || undefined,
    thinkingLevel: row.thinking_level || undefined,
    thinkingDisabled: row.thinking_disabled === null ? undefined : Boolean(row.thinking_disabled),
    thinkingTriggers: row.thinking_triggers || undefined,
  };
}

/**
 * Convert an L2 (Euclidean) distance between two unit-normalized vectors
 * into a cosine similarity in [-1, 1].
 *
 * For unit vectors u, v:  ||u - v||^2 = 2 - 2 * cos(u, v)
 * Therefore:               cos(u, v) = 1 - d^2 / 2
 *
 * Embeddings written by src/embeddings.ts are normalized at write time, so
 * the L2 distance returned by sqlite-vec satisfies the unit-vector identity.
 */
export function l2DistanceToCosineSimilarity(distance: number): number {
  const similarity = 1 - (distance * distance) / 2;
  return Math.max(-1, Math.min(1, similarity));
}

function validateISODate(dateStr: string, paramName: string): void {
  const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoDateRegex.test(dateStr)) {
    throw new Error(`Invalid ${paramName} date: "${dateStr}". Expected YYYY-MM-DD format (e.g., 2025-10-01)`);
  }
  // Verify it's actually a valid date
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid ${paramName} date: "${dateStr}". Not a valid calendar date.`);
  }
}

type Candidate = { id: string; hash: string; archive_path: string; timestamp: string; is_sidechain: number;
  distance: number };  // NULL when it was found by its words
type Group = { best: Candidate; members: Map<string, Candidate> };

const CANDIDATE_COLUMNS = `e.id, e.archive_path, e.timestamp, e.is_sidechain,
        COALESCE(e.text_hash, text_hash(e.user_message, e.assistant_message)) AS hash`;
const MAX_K = 4096; // sqlite-vec's limit
const FEW = 1000; // so many filtered rows are measured one by one, without the vector index

/** Candidates arrive best first; the first of a text decides its rank, the others are its copies. */
function addTo(groups: Map<string, Group>, row: Candidate): void {
  const group = groups.get(row.hash);
  if (group) group.members.set(row.id, row);
  else groups.set(row.hash, { best: row, members: new Map([[row.id, row]]) });
}

/** The first `limit` different texts of rows that come best first. */
function collect(rows: Iterable<Candidate>, limit: number): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    if (groups.size >= limit && !groups.has(row.hash)) break;
    addTo(groups, row);
  }
  return [...groups.values()];
}

/** Main thread before subagents, then the latest. Forks keep the original timestamps, so the file decides. */
function newest(members: Iterable<Candidate>): Candidate {
  const age = (row: Candidate) => {
    try { return fs.statSync(row.archive_path).mtimeMs; } catch { return 0; }
  };
  return [...members].map(row => ({ row, age: age(row) })).sort((a, b) =>
    a.row.is_sidechain - b.row.is_sidechain ||
    (a.row.timestamp === b.row.timestamp ? 0 : a.row.timestamp < b.row.timestamp ? 1 : -1) ||
    b.age - a.age)[0].row;
}

type Filter = { sql: string; params: unknown[] };

const score = (row: Candidate) => row.distance + row.is_sidechain * SIDECHAIN_DISTANCE_PENALTY;

/** Where vectors are searched, and how their rows lead to exchanges (e). */
const VECTORS = {
  start: { table: 'vec_exchanges', from: 'vec_exchanges AS vec CROSS JOIN exchanges AS e ON e.id = vec.id',
    fromExchange: 'exchanges AS e CROSS JOIN vec_exchanges AS vec ON vec.id = e.id' },
  piece: { table: 'vec_text_pieces', from: `vec_text_pieces AS vec CROSS JOIN text_pieces AS p ON p.piece_id = vec.rowid
      CROSS JOIN search_texts AS t ON t.key = p.text_key CROSS JOIN exchanges AS e ON e.text_hash = t.text_hash`,
    fromExchange: `exchanges AS e CROSS JOIN search_texts AS t ON t.text_hash = e.text_hash
      CROSS JOIN text_pieces AS p ON p.text_key = t.key CROSS JOIN vec_text_pieces AS vec ON vec.rowid = p.piece_id` },
};

/**
 * The `limit` texts nearest to the query in one vector table, nearest first. vec0 applies KNN before the
 * WHERE clause, copies of a text are neighbours of equal distance, and a long text has many pieces. So
 * fetch more until enough different texts are left, or everything was seen.
 */
function nearest(db: Database.Database, source: typeof VECTORS.start, vector: Buffer, limit: number,
  filter: Filter, few: boolean): Group[] {
  // Measures every row that passes the filters.
  const exact = (from: string) => collect(db.prepare(`
    SELECT ${CANDIDATE_COLUMNS}, vec_distance_L2(vec.embedding, ?) AS distance
    FROM ${from}
    WHERE 1 ${filter.sql}
    ORDER BY (distance + e.is_sidechain * ?) ASC
  `).iterate(vector, ...filter.params, SIDECHAIN_DISTANCE_PENALTY) as Iterable<Candidate>, limit);
  if (few) return exact(source.fromExchange);

  const stmt = db.prepare(`
    SELECT ${CANDIDATE_COLUMNS}, vec.distance
    FROM ${source.from}
    WHERE vec.embedding MATCH ?
      AND k = ?
      ${filter.sql}
    ORDER BY (vec.distance + e.is_sidechain * ?) ASC
  `);
  const { total } = db.prepare(`SELECT count(*) AS total FROM ${source.table}_rowids`).get() as { total: number };
  for (let k = Math.min(Math.max(limit * 5, 50), MAX_K); ; k = Math.min(k * 4, MAX_K)) {
    const groups = new Map<string, Group>();
    for (const row of stmt.all(vector, k, ...filter.params, SIDECHAIN_DISTANCE_PENALTY)) addTo(groups, row as Candidate);
    if (groups.size >= limit || k >= total) return [...groups.values()].slice(0, limit);
    // The nearest 4096 are nearly all copies or outside the filters: measure every vector instead.
    if (k === MAX_K) return exact(source.from);
  }
}

/** Both groups are of the same text: the better place decides its rank. */
function join(a: Group | undefined, b: Group): Group {
  if (!a) return b;
  const [best, other] = score(a.best) <= score(b.best) ? [a, b] : [b, a];
  return { best: best.best, members: new Map([...other.members, ...best.members]) };
}

/**
 * Texts by meaning. Searches the start vectors and the continuation pieces (src/pieces.ts); a text counts
 * with its nearest piece, so a match deep inside a long exchange counts as much as one at its start.
 */
function byMeaning(db: Database.Database, vector: Buffer, limit: number, filter: Filter): Group[] {
  const few = filter.params.length > 0 && (db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM exchanges AS e
    WHERE 1 ${filter.sql} LIMIT ${FEW + 1})`).get(...filter.params) as { n: number }).n <= FEW;
  const groups = new Map<string, Group>();
  for (const source of searchIndexOn(db) ? [VECTORS.start, VECTORS.piece] : [VECTORS.start]) {
    for (const group of nearest(db, source, vector, limit, filter, few)) {
      groups.set(group.best.hash, join(groups.get(group.best.hash), group));
    }
  }
  return [...groups.values()].sort((a, b) => score(a.best) - score(b.best)).slice(0, limit);
}

/**
 * Texts by keyword relevance (BM25 over the full user + assistant text, English stemming). Any query word
 * may match; rare words weigh more. Main-thread exchanges come before sidechains, as in text mode: a
 * subagent's opening prompt is a dense list of the words it was sent to look for, so it otherwise
 * outranks the conversation where the work happened.
 */
function byKeywords(db: Database.Database, query: string, limit: number, filter: Filter): Group[] {
  const match = ftsQuery(query);
  if (!match) return [];
  const ranked = db.prepare(`
    SELECT t.text_hash
    FROM texts_fts
    CROSS JOIN search_texts AS t ON t.key = texts_fts.rowid
    CROSS JOIN exchanges AS e INDEXED BY idx_text_filters ON e.text_hash = t.text_hash
    WHERE texts_fts MATCH ?
      ${filter.sql}
    ORDER BY e.is_sidechain ASC, bm25(texts_fts)
  `).pluck().iterate(match, ...filter.params) as Iterable<string>;
  const hashes = new Set<string>();
  for (const hash of ranked) {
    if (hashes.size >= limit) break;
    hashes.add(hash);
  }
  // Only now the rows themselves, for the few texts that are left.
  const rows = db.prepare(`SELECT ${CANDIDATE_COLUMNS}, NULL AS distance FROM exchanges AS e
    WHERE e.text_hash = ? ${filter.sql}`);
  return [...hashes].flatMap(hash => collect(rows.all(hash, ...filter.params) as Candidate[], 1));
}

/**
 * Texts that contain every word of the query, in any order and either message, newest first.
 * See #127 - whole-query contiguous substring matching returned empty for typical multi-word searches
 * that are not verbatim phrases. Sidechain rows are de-ranked, not excluded (#128).
 */
function byExactText(db: Database.Database, query: string, limit: number, filter: Filter): Group[] {
  const { sql, params } = buildTextMatchClause(query);
  return collect(db.prepare(`
    SELECT ${CANDIDATE_COLUMNS}, NULL AS distance
    FROM exchanges AS e
    WHERE ${sql}
      ${filter.sql}
    ORDER BY e.is_sidechain ASC, e.timestamp DESC
  `).iterate(...params, ...filter.params) as Iterable<Candidate>, limit);
}

/** Rank constant of reciprocal rank fusion; 60 is the usual value. */
const RRF_K = 60;

/**
 * Weight of the keyword ranking in 'both' mode, relative to the semantic
 * ranking (1). Keyword matching is noisier on the long, word-heavy queries
 * agents write, so it counts half.
 */
const KEYWORD_WEIGHT = 0.5;

/**
 * One single word that looks like a name from code: a commit id, a file name, camelCase. It has little meaning
 * to compare, and at half weight a text found only by it would rank behind the fifty nearest by meaning.
 */
export function isIdentifier(query: string): boolean {
  const word = query.trim();
  return !/\s/.test(word) && /\p{L}|\p{N}/u.test(word) &&
    (/\p{N}/u.test(word) || /[\p{L}\p{N}][_./:\\#@-]+[\p{L}\p{N}]/u.test(word) || /\p{Ll}\p{Lu}/u.test(word));
}
const IDENTIFIER_WEIGHT = 2;

/**
 * Merge rankings by reciprocal rank fusion: an item scores the sum of
 * weight / (RRF_K + rank) over the lists it appears in. It needs no common
 * score scale, so a vector distance and a BM25 score can be combined.
 */
export function fuseRankings(rankings: string[][], weights: number[] = rankings.map(() => 1)): string[] {
  const scores = new Map<string, number>();
  rankings.forEach((ranking, j) => {
    ranking.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + weights[j] / (RRF_K + i + 1)));
  });
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export async function searchConversations(
  query: string,
  options: SearchOptions = {},
  everyCopy = false // all places of each text, for matching several concepts within one conversation
): Promise<SearchResult[]> {
  const { limit = 10, mode = 'both', after, before } = options;
  const sidechainClause = options.include_sidechains !== false ? '' : 'AND e.is_sidechain = 0';

  // Validate date parameters
  if (after) validateISODate(after, '--after');
  if (before) validateISODate(before, '--before');

  const db = initDatabase();
  const { sql: filterClause, params: filterParams } = buildSearchFilters(options);
  const filter = { sql: `${sidechainClause} ${filterClause}`, params: filterParams };
  const results: any[] = [];

  try {
    let found: Group[] = [];

    if (mode === 'vector' || mode === 'both') {
      await initEmbeddings();
      const vector = Buffer.from(new Float32Array(await generateQueryEmbedding(query)).buffer);
      if (mode === 'both' && keywordsComplete(db)) {
        // Longer lists than asked for: the merge can lift a text that ranks low in one and high in the other.
        const depth = Math.max(limit * 5, 50);
        const lists = [byMeaning(db, vector, depth, filter), byKeywords(db, query, depth, filter)];
        // The list by meaning comes last, for its distances.
        const all = new Map<string, Group>();
        for (const group of [...lists[1], ...lists[0]]) {
          const other = all.get(group.best.hash);
          all.set(group.best.hash, other
            ? { best: group.best, members: new Map([...other.members, ...group.members]) } : group);
        }
        found = fuseRankings(lists.map(list => list.map(group => group.best.hash)), 
          [1, isIdentifier(query) ? IDENTIFIER_WEIGHT : KEYWORD_WEIGHT])
          .slice(0, limit).map(hash => all.get(hash)!);
      } else {
        found = byMeaning(db, vector, limit, filter);
      }
    }

    // Without a complete keyword index, 'both' adds the exact matches as it always did.
    if (mode === 'text' || (mode === 'both' && !keywordsComplete(db))) {
      const seen = new Set(found.map(group => group.best.hash));
      found.push(...byExactText(db, query, limit, filter).filter(group => !seen.has(group.best.hash)));
    }

    const copies = db.prepare(`SELECT ${CANDIDATE_COLUMNS} FROM exchanges AS e
      WHERE e.text_hash = ? ${sidechainClause} ${filterClause}`);
    // Rows from before `index --compact` have no hash to look up: one pass over them finds their copies.
    if (found.length && db.prepare('SELECT 1 FROM exchanges WHERE text_hash IS NULL LIMIT 1').get()) {
      const byHash = new Map(found.map(group => [group.best.hash, group]));
      for (const row of db.prepare(`SELECT ${CANDIDATE_COLUMNS} FROM exchanges AS e
        WHERE e.text_hash IS NULL ${sidechainClause} ${filterClause}`).iterate(...filterParams) as Iterable<Candidate>) {
        byHash.get(row.hash)?.members.set(row.id, row);
      }
    }
    const full = db.prepare(`SELECT ${EXCHANGE_SELECT_COLUMNS} FROM exchanges AS e WHERE e.id = ?`);
    for (const { best, members } of found) {
      for (const row of copies.all(best.hash, ...filterParams) as Candidate[]) members.set(row.id, row);
      for (const { id } of everyCopy ? members.values() : [newest(members.values())]) {
        results.push({ ...(full.get(id) as any), distance: best.distance,
          copies: everyCopy ? undefined : members.size - 1 });
      }
    }
  } finally {
    db.close();
  }

  return results.map((row: any) => {
    const exchange = exchangeFromRow(row);

    // Try to load summary if available. Skip error sentinels (#96) so failed
    // summarizations don't surface as the conversation's summary in results.
    const summaryPath = row.archive_path.replace('.jsonl', '-summary.txt');
    let summary: string | undefined;
    if (fs.existsSync(summaryPath)) {
      const raw = fs.readFileSync(summaryPath, 'utf-8');
      if (!isErroredSentinel(raw)) {
        summary = raw.trim();
      }
    }

    // Create snippet (first 200 chars, collapse newlines)
    const snippetText = exchange.userMessage.substring(0, 200).replace(/\s+/g, ' ').trim();
    const snippet = snippetText + (exchange.userMessage.length > 200 ? '...' : '');

    return {
      exchange,
      // Found only by its words: no percentage rather than a made-up one.
      similarity: row.distance == null ? undefined : l2DistanceToCosineSimilarity(row.distance),
      snippet,
      copies: row.copies,
      summary
    } as SearchResult & { summary?: string };
  });
}

// Helper function to count lines in a file efficiently
async function countLines(filePath: string): Promise<number> {
  try {
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity
    });

    let count = 0;
    for await (const line of rl) {
      if (line.trim()) count++;
    }
    return count;
  } catch (error) {
    return 0; // Return 0 if file can't be read
  }
}

function copiesNote(copies: number): string {
  return `Newest place, also in ${copies} ${copies === 1 ? 'copy' : 'copies'}`;
}

// Helper function to get file size in KB
function getFileSizeInKB(filePath: string): number {
  try {
    const stats = fs.statSync(filePath);
    return Math.round(stats.size / 1024 * 10) / 10; // Round to 1 decimal place
  } catch (error) {
    return 0;
  }
}

export async function formatResults(results: Array<SearchResult & { summary?: string }>): Promise<string> {
  if (results.length === 0) {
    return 'No results found.';
  }

  let output = `Found ${results.length} relevant conversation${results.length > 1 ? 's' : ''}:\n\n`;

  // Process results sequentially to get file metadata
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    const date = new Date(result.exchange.timestamp).toISOString().split('T')[0];
    const simPct = result.similarity !== undefined ? Math.round(result.similarity * 100) : null;

    // Header with match percentage
    output += `${index + 1}. [${result.exchange.project}, ${date}]`;
    if (simPct !== null) {
      output += ` - ${simPct}% match`;
    }
    output += '\n';

    if (result.summary) {
      output += `   ${result.summary.length > 1500 ? result.summary.slice(0, 1499) + '…' : result.summary}\n`;
    }

    // Show snippet
    output += `   "${result.snippet}"\n`;

    // Show tool usage if available
    if (result.exchange.toolCalls && result.exchange.toolCalls.length > 0) {
      const toolCounts = new Map<string, number>();
      result.exchange.toolCalls.forEach(tc => {
        toolCounts.set(tc.toolName, (toolCounts.get(tc.toolName) || 0) + 1);
      });
      const toolSummary = Array.from(toolCounts.entries())
        .map(([name, count]) => `${name}(${count})`)
        .join(', ');
      output += `   Tools: ${toolSummary}\n`;
    }

    // Get file metadata
    const fileSizeKB = getFileSizeInKB(result.exchange.archivePath);
    const totalLines = await countLines(result.exchange.archivePath);
    const lineRange = `${result.exchange.lineStart}-${result.exchange.lineEnd}`;

    if (result.copies) output += `   ${copiesNote(result.copies)}\n`;

    // File information with metadata (clean format for smart tool selection)
    output += `   Lines ${lineRange} in ${result.exchange.archivePath} (${fileSizeKB}KB, ${totalLines} lines)\n\n`;
  }

  return output;
}

export async function searchMultipleConcepts(
  concepts: string[],
  options: Omit<SearchOptions, 'mode'> = {}
): Promise<MultiConceptResult[]> {
  const { limit = 10 } = options;

  if (concepts.length === 0) {
    return [];
  }

  // Search for each concept independently
  const conceptResults = await Promise.all(
    concepts.map(concept => searchConversations(concept, { ...options, limit: limit * 5, mode: 'vector' }, true))
  );

  // Build map of conversation path -> array of results (one per concept)
  const conversationMap = new Map<string, Array<SearchResult & { conceptIndex: number }>>();

  conceptResults.forEach((results, conceptIndex) => {
    results.forEach(result => {
      const key = result.exchange.archivePath;
      if (!conversationMap.has(key)) {
        conversationMap.set(key, []);
      }
      conversationMap.get(key)!.push({ ...result, conceptIndex });
    });
  });

  // Find conversations that match ALL concepts. Forks match with the same texts: they are one result.
  const multiConceptResults = new Map<string, MultiConceptResult>();
  const age = (file: string) => {
    try { return fs.statSync(file).mtimeMs; } catch { return 0; }
  };

  for (const [archivePath, results] of conversationMap.entries()) {
    // Check if all concepts are represented
    const representedConcepts = new Set(results.map(r => r.conceptIndex));
    if (representedConcepts.size === concepts.length) {
      // All concepts found in this conversation
      const matches = concepts.map((_concept, index) => results.find(r => r.conceptIndex === index)!);
      const conceptSimilarities = matches.map(match => match.similarity || 0);

      const averageSimilarity = conceptSimilarities.reduce((sum, sim) => sum + sim, 0) / conceptSimilarities.length;

      // Use the first result's exchange data (they're all from the same conversation)
      const firstResult = results[0];

      const texts = matches.map(m => textHash(m.exchange.userMessage, m.exchange.assistantMessage)).join();
      const other = multiConceptResults.get(texts);
      const show = other && age(other.exchange.archivePath) >= age(archivePath) ? other : firstResult;
      multiConceptResults.set(texts, {
        exchange: show.exchange,
        snippet: show.snippet,
        conceptSimilarities,
        averageSimilarity,
        copies: other ? other.copies! + 1 : 0
      });
    }
  }

  // Sort by average similarity (highest first)
  return [...multiConceptResults.values()].sort((a, b) => b.averageSimilarity - a.averageSimilarity)
    .slice(0, limit);
}

export async function formatMultiConceptResults(
  results: MultiConceptResult[],
  concepts: string[]
): Promise<string> {
  if (results.length === 0) {
    return `No conversations found matching all concepts: ${concepts.join(', ')}`;
  }

  let output = `Found ${results.length} conversation${results.length > 1 ? 's' : ''} matching all concepts [${concepts.join(' + ')}]:\n\n`;

  // Process results sequentially to get file metadata
  for (let index = 0; index < results.length; index++) {
    const result = results[index];
    const date = new Date(result.exchange.timestamp).toISOString().split('T')[0];
    const avgPct = Math.round(result.averageSimilarity * 100);

    // Header with average match percentage
    output += `${index + 1}. [${result.exchange.project}, ${date}] - ${avgPct}% avg match\n`;

    // Show individual concept scores
    const scores = result.conceptSimilarities
      .map((sim, i) => `${concepts[i]}: ${Math.round(sim * 100)}%`)
      .join(', ');
    output += `   Concepts: ${scores}\n`;

    // Show snippet
    output += `   "${result.snippet}"\n`;

    // Show tool usage if available
    if (result.exchange.toolCalls && result.exchange.toolCalls.length > 0) {
      const toolCounts = new Map<string, number>();
      result.exchange.toolCalls.forEach(tc => {
        toolCounts.set(tc.toolName, (toolCounts.get(tc.toolName) || 0) + 1);
      });
      const toolSummary = Array.from(toolCounts.entries())
        .map(([name, count]) => `${name}(${count})`)
        .join(', ');
      output += `   Tools: ${toolSummary}\n`;
    }

    // Get file metadata
    const fileSizeKB = getFileSizeInKB(result.exchange.archivePath);
    const totalLines = await countLines(result.exchange.archivePath);
    const lineRange = `${result.exchange.lineStart}-${result.exchange.lineEnd}`;

    if (result.copies) output += `   ${copiesNote(result.copies)}\n`;

    // File information with metadata (clean format for smart tool selection)
    output += `   Lines ${lineRange} in ${result.exchange.archivePath} (${fileSizeKB}KB, ${totalLines} lines)\n\n`;
  }

  return output;
}
