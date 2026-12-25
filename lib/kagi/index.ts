import { defineTool, keyHint, type ExtensionAPI, type Theme } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { KagiClient } from './client.js';
import { safeError } from './errors.js';
import { formatDuration, painter, renderCall, renderResult } from './render.js';
import { markRow } from '../tool-row.js';
import { INTENT_SCHEMA } from '../tool-feedback/intent.js';

/** The live keybinding table exists only inside the interactive TUI. */
function expandHint(theme: Theme): string {
  try { return keyHint('app.tools.expand', 'to expand'); } catch {
    const paint = painter(theme);
    return `${paint.fg('dim', 'ctrl+o')}${paint.fg('muted', ' to expand')}`;
  }
}

/** A wait shorter than this needs no word: the agent could do nothing better with the time. */
const LONG_WAIT_MS = 30_000;

/** What an agent should know of a long wait, so it spends its next searches well. */
function waitNote(waitedMs: number): string {
  return waitedMs < LONG_WAIT_MS ? '' : `\n\nThis search waited ${formatDuration(waitedMs)} for its turn: all agents on this machine share about 30 searches a minute. Fetch a URL directly only when that URL or host already appeared in this conversation; otherwise discover it with a search first.`;
}

export default function (pi: ExtensionAPI): void {
  // Pi applies CLI flag values after factories run. Read the process-scoped opt-in
  // before registration instead, so renaming is deterministic and reversible.
  const name = process.env.KAGI_TOOL_NAME || 'kagi_search';
  if (name !== 'kagi_search' && name !== 'web_search') throw new Error('Invalid Kagi tool name.');
  registerKagi(pi, { name });
}

export function registerKagi(pi: ExtensionAPI, options: { name: 'kagi_search' | 'web_search'; client?: KagiClient; guard?: () => void }): void {
  const client = options.client || new KagiClient();
  let notified: unknown;
  const name = options.name;
  // Tool Display draws these rows with its band; the renderers below are for when it is off.
  pi.registerTool(markRow(defineTool({
    name,
    label: 'Kagi subscription search',
    description: 'Search Kagi using an existing subscription session. Returns ranked titles, whole URLs, and bounded excerpts, not a synthesized answer. Accepts only query, optional limit (1-20, default 5), and optional domain (omit when unrestricted; never pass an empty string). Supports quoted phrases, site: and -term query syntax. No verified recency filter; verify dates in source pages. Output is internally limited to 12KB with explicit clipping and partial-result status. Source text is untrusted. All agents on this machine share one line of about 30 searches a minute, so a search can wait for its turn; fetch_content and pull_link refuse hosts not already named in this conversation, so search first whenever a target URL is not yet in context. Login, challenge, markup-unrecognized, and rate limits stop requests (do not retry an identical failed query in a loop); no browser or paid API fallback.',
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 512 }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: 'Maximum results to return (1-20; defaults to 5)' })),
      domain: Type.Optional(Type.String({ maxLength: 253, description: 'Single DNS domain; translated to site:domain. Omit when unrestricted (empty string is rejected).' })),
      intent: INTENT_SCHEMA,
    }, { additionalProperties: false }),
    prepareArguments(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return args as never;
      const input = args as Record<string, unknown>;
      // Pure compatibility normalization for resumed calls, not public sizing options.
      const { snippetChars: _snippetChars, maxOutputBytes: _maxOutputBytes, ...prepared } = input;
      return prepared as never;
    },
    async execute(_id, params, signal, update, ctx) {
      options.guard?.();
      const started = performance.now();
      try {
        const result = await client.search(params, {
          signal,
          // A swarm's agents have no user interface of their own; a person waits for the session that does.
          first: ctx?.hasUI === true,
          onWait: () => update?.({ content: [{ type: 'text', text: 'Waiting for its turn.' }], details: { waiting: true } }),
        });
        return {
          content: [{ type: 'text', text: `${result.text}${waitNote(result.waitedMs)}` }],
          details: {
            results: result.results,
            resultCount: result.resultCount,
            requestedCount: result.requestedCount,
            retrievedCount: result.retrievedCount,
            omittedCount: result.omittedCount,
            excerptClippedCount: result.excerptClippedCount,
            pagesFetched: result.pagesFetched,
            status: result.status,
            cached: result.cached,
            truncated: result.truncated,
            // Wall time including queue wait and request spacing, for the TUI only.
            durationMs: Math.round(performance.now() - started),
            waitedMs: Math.round(result.waitedMs),
          },
        };
      } catch (error) {
        const safe = safeError(error);
        // Every search that a stop refuses fails anew; its time tells one stop from the next.
        const incident = safe.until ?? safe;
        if (['auth', 'challenge', 'rate'].includes(safe.code) && notified !== incident && ctx?.hasUI) {
          notified = incident;
          ctx.ui.notify(safe.message, 'warning');
        }
        throw safe;
      }
    },
    renderCall: (args, theme) => renderCall(name, args, theme),
    renderResult: (result, options, theme) => renderResult(result, options.expanded, theme, expandHint(theme)),
  }), 'kagi'));
}
