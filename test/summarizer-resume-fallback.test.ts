import { it, expect, vi } from 'vitest';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { summarizeConversation, formatConversationText } from '../src/summarizer.js';
import type { ConversationExchange } from '../src/types.js';
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

delete process.env.EPISODIC_MEMORY_API_MODEL;   // the default is tested here, not this machine's setting

it.each(['claude','codex'])('one bounded %s query even for huge histories', async harness => {
  const rows = Array.from({length: 100}, (_, i) => ({
    harness, sessionId: 'original', userMessage: 'task-' + i + '-' + 'u'.repeat(5000),
    assistantMessage: 'answer-' + i + '-' + 'a'.repeat(7000),
    toolCalls: [{toolResult: 'private-tool-output'}],
  })) as ConversationExchange[];
  vi.mocked(query).mockReset().mockImplementation(async function*() {
    yield {type:'result', result:'<summary>Done</summary>'} as any;
  } as any);
  expect(await summarizeConversation(rows)).toBe('Done');
  expect(query).toHaveBeenCalledTimes(1);
  const { prompt, options } = vi.mocked(query).mock.calls[0][0];
  expect(options).not.toHaveProperty('resume');
  expect(options?.model).toBe('claude-haiku-5-5');
  expect(prompt).not.toContain('private-tool-output');
  const text = formatConversationText(rows);
  expect(prompt).toContain(text);
  expect(text.length).toBeLessThanOrEqual(30000);
  expect(text).toMatch(/task-0-.*….*task-99-.*….*task-98-.*answer-99-.*…/s);
  expect(text).not.toContain('answer-98-');
  expect(text).not.toContain('task-1-');
});

it('rejects a placeholder or failed success subtype without another call', async () => {
  const rows = [{userMessage:'q'.repeat(500), assistantMessage:'ok'}] as ConversationExchange[];
  for (const [result,is_error] of [['Prompt is too long',true],['<summary>Error: Unable to summarize conversation.</summary>',false]]) {
    vi.mocked(query).mockReset().mockImplementation(async function*() {
      yield {type:'result', subtype:'success', result, is_error} as any;
    } as any);
    await expect(summarizeConversation(rows)).rejects.toThrow();
    expect(query).toHaveBeenCalledTimes(1);
  }
});

const rows = (...messages: string[]) => messages.map(userMessage => ({ userMessage, assistantMessage: 'answer' })) as ConversationExchange[];

it('keeps the messages of the user whole as long as they fit', () => {
  const messages = ['task ' + 'a'.repeat(9000), 'b'.repeat(3000) + ' end', 'short', 'c'.repeat(8000) + ' end'];
  const text = formatConversationText(rows(...messages));
  for (const message of messages) expect(text).toContain(message);
});

it('otherwise shortens only the longest, in the middle and all to the same length', () => {
  const pastes = [1, 2, 3, 4].map(i => `begin${i} ` + 'x'.repeat(20000) + ` request${i}`);
  const short = ['yes', 'do the second one', 'y'.repeat(1500)];
  const text = formatConversationText(rows('the task', ...pastes, ...short));
  expect(text.length).toBeLessThanOrEqual(30000);
  expect(text.length).toBeGreaterThan(29900);
  for (const message of ['the task', ...short]) expect(text).toContain(message);
  const lines = text.split('\n').filter(line => line.includes('begin'));
  expect(lines).toHaveLength(4);
  lines.reverse().forEach((line, i) => expect(line).toMatch(new RegExp(`^User: begin${i + 1} x+ … x+ request${i + 1}$`)));
  expect(new Set(lines.map(line => line.length)).size).toBe(1);
});

it('leaves out the oldest later messages when there are too many, and never halves an emoji', () => {
  const text = formatConversationText(rows('the task', ...Array.from({ length: 300 }, (_, i) => `message${i} ` + '😀'.repeat(200))));
  expect(text.length).toBeLessThanOrEqual(30000);
  expect(text).toContain('message299 ');
  expect(text).not.toContain('message0 ');
  expect(text).toMatch(/\n…\nLast answer: answer$/);
  expect(text.isWellFormed()).toBe(true);
});
