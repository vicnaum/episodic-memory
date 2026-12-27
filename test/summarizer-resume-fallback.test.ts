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
