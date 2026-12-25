import { describe, expect, it, vi, afterEach } from 'vitest';
import extension from '../../lib/kagi/index.js';
import { rowKind } from '../../lib/tool-row.js';
vi.mock('../../lib/kagi/client.js', () => ({ KagiClient: class { search = vi.fn(async () => ({ text: 'fixture output', results: [{ rank: 1, title: 'T', url: 'https://e.test/', snippet: 's', excerptClipped: false }], cached: false, resultCount: 1, requestedCount: 1, retrievedCount: 1, omittedCount: 0, excerptClippedCount: 0, pagesFetched: 1, status: 'complete', truncated: false, waitedMs: 0 })) } }));
afterEach(() => vi.unstubAllEnvs());
describe('Pi registration', () => {
  it('registers default tool and executes through the client', async () => {
    vi.stubEnv('KAGI_TOOL_NAME', '');
    const pi = { registerTool: vi.fn() };
    extension(pi as never);
    const tool = pi.registerTool.mock.calls[0][0];
    expect(tool.name).toBe('kagi_search');
    // Tool Display draws its rows with a layout of its own.
    expect(rowKind(tool)).toBe('kagi');
    // Sequential would make Pi run every tool call in the same batch one at a time.
    expect(tool.executionMode).toBeUndefined();
    expect(await tool.execute('fixture', { query: 'test' })).toEqual({
      content: [{ type: 'text', text: 'fixture output' }],
      details: { results: [{ rank: 1, title: 'T', url: 'https://e.test/', snippet: 's', excerptClipped: false }], resultCount: 1, requestedCount: 1, retrievedCount: 1, omittedCount: 0, excerptClippedCount: 0, pagesFetched: 1, status: 'complete', cached: false, truncated: false, durationMs: expect.any(Number), waitedMs: 0 },
    });
  });
  it('allows an explicitly reversible rename only', () => {
    vi.stubEnv('KAGI_TOOL_NAME', 'web_search');
    const pi = { registerTool: vi.fn() }; extension(pi as never);
    expect(pi.registerTool.mock.calls[0][0].name).toBe('web_search');
    vi.stubEnv('KAGI_TOOL_NAME', 'bash'); expect(() => extension(pi as never)).toThrow('tool name');
  });
  it('registers renderers that show the query and the returned records', () => {
    vi.stubEnv('KAGI_TOOL_NAME', 'web_search');
    const pi = { registerTool: vi.fn() }; extension(pi as never);
    const tool = pi.registerTool.mock.calls[0][0];
    const theme = { fg: (_k: string, t: string) => t, bold: (t: string) => t };
    expect(tool.renderCall({ query: 'hello', limit: 3 }, theme, {}).render(80)[0].trimEnd()).toBe('web_search "hello" limit 3');
    const details = { results: [{ rank: 1, title: 'T', url: 'https://e.test/', snippet: 's', excerptClipped: false }], resultCount: 1, requestedCount: 1, status: 'complete' };
    const lines = tool.renderResult({ content: [{ type: 'text', text: 'ignored' }], details }, { expanded: false, isPartial: false }, theme, {}).render(120);
    // The host is an OSC 8 hyperlink; strip the escape framing to check the visible text.
    expect(lines[1].replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '').trimEnd()).toBe('1. T  e.test');
    // Outside the interactive TUI the keybinding table is absent, so the hint falls back.
    expect(lines[2].trimEnd()).toBe('1 result (ctrl+o to expand)');
  });
});

import { registerKagi } from '../../lib/kagi/index.js';
import { KagiError } from '../../lib/kagi/errors.js';
it('notifies only once per credential failure incident and throws safe actionable errors', async () => {
  const failure = new KagiError('auth');
  const search = vi.fn().mockRejectedValue(failure);
  const pi = { registerTool: vi.fn() };
  registerKagi(pi as never, { name: 'web_search', client: { search } as never });
  const tool = pi.registerTool.mock.calls[0][0];
  const ctx = { hasUI: true, ui: { notify: vi.fn() } };
  for (let i = 0; i < 3; i++) await expect(tool.execute('id', { query: 'x' }, undefined, undefined, ctx)).rejects.toThrow('token FILE');
  expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
  search.mockRejectedValue(new KagiError('auth'));
  await expect(tool.execute('id', { query: 'x' }, undefined, undefined, ctx)).rejects.toThrow('never paste it into chat');
  expect(ctx.ui.notify).toHaveBeenCalledTimes(2);
});

const found = { text: 'fixture output', results: [], cached: false, resultCount: 0, requestedCount: 1, retrievedCount: 0, omittedCount: 0, excerptClippedCount: 0, pagesFetched: 1, status: 'complete', truncated: false };
function toolWith(search: unknown) {
  const pi = { registerTool: vi.fn() };
  registerKagi(pi as never, { name: 'web_search', client: { search } as never });
  return pi.registerTool.mock.calls[0][0];
}
it("puts the user's own search ahead, and an agent's in the line", async () => {
  const search = vi.fn(async () => ({ ...found, waitedMs: 0 }));
  const tool = toolWith(search);
  await tool.execute('id', { query: 'x' }, undefined, undefined, { hasUI: true, ui: { notify: vi.fn() } });
  await tool.execute('id', { query: 'x' }, undefined, undefined, { hasUI: false });
  expect(search.mock.calls.map(([, options]: any) => options.first)).toEqual([true, false]);
});
it('says that a search waits for its turn, and tells the agent when that was long', async () => {
  let waited = 4_000;
  const search = vi.fn(async (_input: unknown, options: any) => { options.onWait(); return { ...found, waitedMs: waited }; });
  const tool = toolWith(search);
  const update = vi.fn();
  const short = await tool.execute('id', { query: 'x' }, undefined, update, { hasUI: false });
  expect(update).toHaveBeenCalledWith({ content: [{ type: 'text', text: 'Waiting for its turn.' }], details: { waiting: true } });
  expect(short.content[0].text).toBe('fixture output');
  waited = 95_000;
  const long = await tool.execute('id', { query: 'x' }, undefined, update, { hasUI: false });
  expect(long.content[0].text).toMatch(/^fixture output\n\nThis search waited 1m35s for its turn: .*30 searches a minute\. Fetch a URL directly only when that URL or host already appeared in this conversation/);
});
it('notifies once for each time that Kagi stops the searches', async () => {
  const search = vi.fn().mockImplementation(async () => { throw new KagiError('rate', 1_800_000_000_000); });
  const tool = toolWith(search);
  const ctx = { hasUI: true, ui: { notify: vi.fn() } };
  for (let i = 0; i < 3; i++) await expect(tool.execute('id', { query: 'x' }, undefined, undefined, ctx)).rejects.toThrow('start again at');
  expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
});
