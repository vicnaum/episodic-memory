import Database from 'better-sqlite3';
import { initDatabase, textHash } from './db.js';
import { initEmbeddings, generateQueryEmbedding } from './embeddings.js';
import { SearchResult, ConversationExchange, MultiConceptResult } from './types.js';
import { isErroredSentinel } from './summary-sentinel.js';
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
  distance: number };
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

export async function searchConversations(
  query: string,
  options: SearchOptions = {},
  everyCopy = false // all places of each text, for matching several concepts within one conversation
): Promise<SearchResult[]> {
  const { limit = 10, mode = 'both', after, before } = options;
  const includeSidechains = options.include_sidechains !== false;
  const sidechainClause = includeSidechains ? '' : 'AND e.is_sidechain = 0';

  // Validate date parameters
  if (after) validateISODate(after, '--after');
  if (before) validateISODate(before, '--before');

  const db = initDatabase();
  const { sql: filterClause, params: filterParams } = buildSearchFilters(options);
  const results: any[] = [];

  try {
    let found: Group[] = [];

    if (mode === 'vector' || mode === 'both') {
      // vec0 applies KNN before the WHERE clause, and copies of one text are neighbours of equal
      // distance. So fetch more until enough different texts are left, or everything was seen.
      await initEmbeddings();
      const vector = Buffer.from(new Float32Array(await generateQueryEmbedding(query)).buffer);
      const stmt = db.prepare(`
        SELECT ${CANDIDATE_COLUMNS}, vec.distance
        FROM vec_exchanges AS vec
        JOIN exchanges AS e ON vec.id = e.id
        WHERE vec.embedding MATCH ?
          AND k = ?
          ${sidechainClause}
          ${filterClause}
        ORDER BY (vec.distance + e.is_sidechain * ?) ASC
      `);
      const { total } = db.prepare('SELECT count(*) AS total FROM vec_exchanges_rowids').get() as { total: number };
      // Measures every row that passes the filters. `from` says which table leads.
      const exact = (from: string) => collect(db.prepare(`
        SELECT ${CANDIDATE_COLUMNS}, vec_distance_L2(vec.embedding, ?) AS distance
        FROM ${from} ON e.id = vec.id
        WHERE 1 ${sidechainClause} ${filterClause}
        ORDER BY (distance + e.is_sidechain * ?) ASC
      `).iterate(vector, ...filterParams, SIDECHAIN_DISTANCE_PENALTY) as Iterable<Candidate>, limit);
      const few = filterClause !== '' && (db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM exchanges AS e
        WHERE 1 ${sidechainClause} ${filterClause} LIMIT ${FEW + 1})`).get(...filterParams) as { n: number }).n <= FEW;
      if (few) found = exact('exchanges AS e CROSS JOIN vec_exchanges AS vec');
      else for (let k = Math.min(Math.max(limit * 5, 50), MAX_K); ; k = Math.min(k * 4, MAX_K)) {
        const groups = new Map<string, Group>();
        for (const row of stmt.all(vector, k, ...filterParams, SIDECHAIN_DISTANCE_PENALTY)) {
          addTo(groups, row as Candidate);
        }
        found = [...groups.values()].slice(0, limit);
        if (groups.size >= limit || k >= total) break;
        if (k < MAX_K) continue;
        // The nearest 4096 are nearly all copies or outside the filters: measure every vector instead.
        found = exact('vec_exchanges AS vec CROSS JOIN exchanges AS e');
        break;
      }
    }

    if (mode === 'text' || mode === 'both') {
      // Text search: AND of per-token LIKE patterns so multi-word queries match
      // when every term appears somewhere in the exchange (any order, either field).
      // See #127 — whole-query contiguous substring matching returned empty for
      // typical multi-word searches that are not verbatim phrases. Sidechain rows
      // are de-ranked (ordered after main-thread rows), not excluded (#128).
      const { sql: textMatchSql, params: textMatchParams } = buildTextMatchClause(query);
      const rows = db.prepare(`
        SELECT ${CANDIDATE_COLUMNS}, 0 AS distance
        FROM exchanges AS e
        WHERE ${textMatchSql}
          ${sidechainClause}
          ${filterClause}
        ORDER BY e.is_sidechain ASC, e.timestamp DESC
      `).iterate(...textMatchParams, ...filterParams);
      const seen = new Set(found.map(group => group.best.hash));
      found.push(...collect(rows as Iterable<Candidate>, limit).filter(group => !seen.has(group.best.hash)));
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
      similarity: mode === 'text' ? undefined : l2DistanceToCosineSimilarity(row.distance),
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
      output += `   ${result.summary.length > 400 ? result.summary.slice(0, 399) + '…' : result.summary}\n`;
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
