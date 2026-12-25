import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { KagiClient } from '../../lib/kagi/client.js';
import { SearchSlots, TurnLine } from '../../lib/kagi/pacing.js';
import { FileTurns, TURN_MS, TURNS_KEPT, turnsFolder } from '../../lib/kagi/turns.js';
import { FreeTurns, SimClock } from './support/line.js';

const html = (url: string) => `<div class="search-result"><a class="__sri_title_link" href="${url}">Safe</a></div>`;
const page = (url = 'https://example.test/') => new Response(html(url), { headers: { 'content-type': 'text/html' } });
const refused = (status: number, retryAfter?: string) => new Response('', { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} });
const flushTurns = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};
const MINUTE = 60_000;
/** 30 a minute, and the turns that a quiet spell left. */
const MOST_A_MINUTE = MINUTE / TURN_MS + TURNS_KEPT + 1;

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagi-line-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'kagi');
}

/** A Kagi that notes when each request came, and by whom. */
function kagi(clock: SimClock, answer: (nth: number) => Response = () => page()) {
  const seen: Array<{ at: number; query: string }> = [];
  const fetcher = (async (url: URL) => {
    seen.push({ at: clock.now(), query: new URL(url).searchParams.get('q') ?? '' });
    return answer(seen.length);
  }) as unknown as typeof fetch;
  return { seen, fetcher };
}

/** An agent: a client of its own on the machine's line, as each worker of each Pi process has. */
const agent = (dir: string, clock: SimClock, fetcher: typeof fetch, extra = {}) =>
  new KagiClient({ credential: async () => 'test-secret', fetcher, clock, turns: new FileTurns(dir), ...extra });

const busiestMinute = (starts: readonly number[]) => Math.max(...starts.map(from => starts.filter(at => at >= from && at < from + MINUTE).length));

describe('one line for every agent of the machine', () => {
  it('answers 105 searches of 20 agents in turn, about 30 a minute, and fails none', async () => {
    const clock = new SimClock(); const dir = folder();
    const { seen, fetcher } = kagi(clock);
    const agents = Array.from({ length: 20 }, () => agent(dir, clock, fetcher));
    const started = clock.now();
    const results = await clock.run(Promise.all(Array.from({ length: 105 }, (_, n) => agents[n % 20].search({ query: `q${n}` }))));
    expect(results.every(result => result.resultCount === 1)).toBe(true);
    expect(seen).toHaveLength(105);
    expect(busiestMinute(seen.map(request => request.at))).toBeLessThanOrEqual(MOST_A_MINUTE);
    expect(clock.now() - started).toBeLessThan(105 * TURN_MS + 5_000);
  });

  it('starts a batch at once after a quiet spell', async () => {
    const clock = new SimClock(); const { seen, fetcher } = kagi(clock);
    const client = agent(folder(), clock, fetcher, { concurrency: 10 });
    const started = clock.now();
    await clock.run(Promise.all(Array.from({ length: TURNS_KEPT }, (_, n) => client.search({ query: `q${n}` }))));
    expect(seen.map(request => request.at - started)).toEqual(Array(TURNS_KEPT).fill(0));
  });

  it('lets the search that has waited longest go next', async () => {
    const clock = new SimClock(); const dir = folder(); const { seen, fetcher } = kagi(clock);
    const searches: Array<Promise<unknown>> = [];
    for (let n = 0; n < 40; n++) {
      searches.push(agent(dir, clock, fetcher).search({ query: String(n).padStart(2, '0') }));
      await clock.run(clock.wait(300, new AbortController().signal));
    }
    await clock.run(Promise.all(searches));
    const order = seen.slice(TURNS_KEPT).map(request => Number(request.query));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("lets the user's own search go ahead of the agents'", async () => {
    const clock = new SimClock(); const dir = folder(); const { seen, fetcher } = kagi(clock);
    const agents = Promise.all(Array.from({ length: 60 }, (_, n) => agent(dir, clock, fetcher).search({ query: `agent ${n}` })));
    await clock.run(clock.wait(30_000, new AbortController().signal));
    const asked = clock.now();
    await clock.run(agent(dir, clock, fetcher).search({ query: 'mine' }, { first: true }));
    expect(clock.now() - asked).toBeLessThanOrEqual(TURN_MS);
    await clock.run(agents);
    expect(seen).toHaveLength(61);
  });

  it('leaves the turns that others have taken when it takes an older one', () => {
    const dir = folder();
    const [ahead, behind] = [new FileTurns(dir), new FileTurns(dir)];
    expect([1002, 1005, 1006].map(turn => ahead.take(turn))).toEqual([true, true, true]);
    expect(behind.take(1000)).toBe(true);
    expect([1002, 1005, 1006].map(turn => behind.take(turn))).toEqual([false, false, false]);
  });

  it('gives each turn to one of several processes', async () => {
    const dir = folder();
    const script = `import { FileTurns } from ${JSON.stringify(resolve('lib/kagi/turns.ts'))};
      const turns = new FileTurns(process.argv[1]); const mine = [];
      process.stdout.write('READY\\n');
      process.stdin.resume();
      await new Promise(resolve => process.stdin.once('data', resolve));
      for (let turn = 1000; turn < 1050; turn++) if (turns.take(turn)) mine.push(turn);
      process.stdout.write(JSON.stringify(mine) + '\\n');`;
    const children = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['pipe', 'pipe', 'inherit'] });
      let text = '';
      let readyResolve!: () => void;
      let readyReject!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
      });
      let sawReady = false;
      const done = new Promise<{ ok: true; mine: number[] } | { ok: false; error: Error }>((resolve) => {
        const fail = (error: Error) => {
          if (!sawReady) readyReject(error);
          resolve({ ok: false, error });
        };
        child.stdout.on('data', chunk => {
          text += String(chunk);
          if (!sawReady && text.includes('READY\n')) {
            sawReady = true;
            text = text.replace('READY\n', '');
            readyResolve();
          }
        });
        child.once('error', fail);
        child.once('close', code => {
          if (code === 0 && sawReady) resolve({ ok: true, mine: JSON.parse(text.trim()) });
          else fail(new Error(`exit ${code}`));
        });
      });
      return { child, ready, done };
    });
    try {
      await Promise.all(children.map(entry => entry.ready));
      for (const entry of children) {
        entry.child.stdin.end('go\n');
      }
      const results = await Promise.all(children.map(entry => entry.done));
      const mine = results.map(result => {
        if (!result.ok) throw result.error;
        return result.mine;
      });
      expect(mine.flat().sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, n) => 1000 + n));
    } finally {
      for (const entry of children) {
        if (entry.child.exitCode === null && entry.child.signalCode === null) entry.child.kill('SIGKILL');
      }
    }
  });

  it('keeps a few files, none of them with a query', async () => {
    const clock = new SimClock(); const dir = folder(); const { fetcher } = kagi(clock);
    const client = agent(dir, clock, fetcher);
    for (let n = 0; n < 200; n++) await clock.run(client.search({ query: `private ${n}` }));
    const names = readdirSync(dir);
    expect(names.length).toBeLessThan(100);
    expect(names.every(name => /^turn-\d+$/.test(name))).toBe(true);
  });

  it('paces its own process when the folder cannot be written', async () => {
    const clock = new SimClock(); const { seen, fetcher } = kagi(clock);
    const file = join(tmpdir(), `kagi-not-a-folder-${process.pid}`);
    writeFileSync(file, ''); onTestFinished(() => rmSync(file, { force: true }));
    const agents = Array.from({ length: 4 }, () => agent(join(file, 'kagi'), clock, fetcher));
    await clock.run(Promise.all(Array.from({ length: 40 }, (_, n) => agents[n % 4].search({ query: `q${n}` }))));
    expect(busiestMinute(seen.map(request => request.at))).toBeLessThanOrEqual(MOST_A_MINUTE);
  });

  it('goes on when the clock is set back', async () => {
    const clock = new SimClock(); const { fetcher } = kagi(clock);
    const client = agent(folder(), clock, fetcher);
    for (let n = 0; n < 20; n++) await clock.run(client.search({ query: `q${n}` }));
    clock.time -= 3_600_000;
    const back = clock.now();
    await clock.run(client.search({ query: 'after' }));
    expect(clock.now() - back).toBeLessThanOrEqual(2 * TURN_MS);
  });

  it('goes on when the hold file is damaged', async () => {
    const clock = new SimClock(); const dir = folder(); const { fetcher } = kagi(clock);
    const client = agent(dir, clock, fetcher);
    await clock.run(client.search({ query: 'a' }));
    for (const text of ['{', 'null', '{"code":"rate","id":3}', JSON.stringify({ code: 'rate', id: 'x', until: 'soon', tries: 1 })]) {
      writeFileSync(join(dir, 'hold.json'), text);
      expect(new FileTurns(dir).hold()).toBeUndefined();
    }
  });

  it('is in the state folder', () => {
    expect(turnsFolder({ XDG_STATE_HOME: '/state' }, '/home/u')).toBe('/state/pi-extras/kagi');
    expect(turnsFolder({}, '/home/u')).toBe('/home/u/.local/state/pi-extras/kagi');
  });
});

describe('when Kagi asks for fewer requests', () => {
  it('holds every agent for the time that it names, then answers them all', async () => {
    const clock = new SimClock(); const dir = folder();
    const { seen, fetcher } = kagi(clock, nth => (nth <= 3 ? refused(429, '90') : page()));
    const started = clock.now();
    const results = await clock.run(Promise.all(['a', 'b', 'c'].map(query => agent(dir, clock, fetcher, { concurrency: 1 }).search({ query }))));
    expect(results.every(result => result.resultCount === 1)).toBe(true);
    const [, , , ...again] = seen.map(request => request.at - started);
    expect(again).toHaveLength(3);
    expect(again[0]).toBeGreaterThanOrEqual(90_000);
    // One after the other: the turns that passed during the hold are gone.
    expect(again[2] - again[0]).toBeGreaterThanOrEqual(TURN_MS);
  });

  it('waits longer each time that it refuses again, and says when searches start again', async () => {
    const clock = new SimClock(); const { seen, fetcher } = kagi(clock, () => refused(429));
    const client = agent(folder(), clock, fetcher);
    const error = await clock.run(client.search({ query: 'a' }).catch(error => error));
    expect(error).toMatchObject({ code: 'rate', until: expect.any(Number) });
    expect(error.message).toMatch(/again at \d\d:\d\d/);
    const gaps = seen.slice(1).map((request, n) => request.at - seen[n].at);
    expect(gaps[0]).toBeGreaterThanOrEqual(MINUTE);
    expect(gaps[1]).toBeGreaterThanOrEqual(2 * MINUTE);
  });

  it('fails at once, with no request, while a long hold lasts, for every process', async () => {
    const clock = new SimClock(); const dir = folder();
    const { seen, fetcher } = kagi(clock, () => refused(429, '3600'));
    await expect(clock.run(agent(dir, clock, fetcher).search({ query: 'a' }))).rejects.toMatchObject({ code: 'rate' });
    const asked = clock.now();
    await expect(clock.run(agent(dir, clock, fetcher).search({ query: 'b' }))).rejects.toMatchObject({ code: 'rate', until: asked + 3_600_000 });
    expect(clock.now()).toBe(asked);
    expect(seen).toHaveLength(1);
  });

  it('fails no search while the refusals last under two minutes, then caps rate-limit retries', async () => {
    const clock = new SimClock(); const dir = folder(); const began = clock.now();
    const { seen, fetcher } = kagi(clock, () => (clock.now() - began < 100_000 ? refused(429) : page()));
    const agents = Array.from({ length: 5 }, () => agent(dir, clock, fetcher));
    const results = await clock.run(Promise.all(agents.map((client, n) => client.search({ query: `q${n}` }))));
    expect(results.every(result => result.resultCount === 1)).toBe(true);
    expect(seen.length).toBeLessThan(20);
  });

  it('caps RateLimited retries per search even with short Retry-After and writes redacted markup diagnostics', async () => {
    const clock = new SimClock(); const dir = folder();
    const { seen, fetcher } = kagi(clock, () => refused(429, '5'));
    const client = agent(dir, clock, fetcher);
    await expect(clock.run(client.search({ query: 'bounded-429' }))).rejects.toMatchObject({ code: 'rate', until: expect.any(Number) });
    expect(seen.length).toBeLessThanOrEqual(3);

    // Unrecognized markup records structural diagnostics with zero query, raw HTML, or credential text.
    const diagDir = folder();
    const secret = 'kagi-super-secret-token-999';
    const query = 'sensitive-medical-query-xyz';
    const rawHtml = `<html><head><title>${query}</title></head><body><main class="kagi-new-layout ${query} ${secret}"><div class="unexpected-card">${secret}</div></main></body></html>`;
    const markupClient = new KagiClient({
      credential: async () => secret,
      fetcher: (async () => new Response(rawHtml, { headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch,
      clock,
      turns: new FileTurns(diagDir),
    });
    await expect(clock.run(markupClient.search({ query }))).rejects.toMatchObject({ code: 'markup' });
    const { readFileSync } = await import('node:fs');
    const rawLog = readFileSync(join(diagDir, 'parser-diagnostics.jsonl'), 'utf8');
    expect(rawLog).not.toContain(secret);
    expect(rawLog).not.toContain(query);
    expect(rawLog).not.toContain('<html');
    const entry = JSON.parse(rawLog.trim());
    expect(entry).toMatchObject({ resultLinks: 0, emptyMarkers: 0, hasMain: true });
    expect(entry.topClasses).toContain('kagi-new-layout');
    expect(entry.topClasses).not.toContain(query);
    expect(entry.topClasses).not.toContain(secret);
  });

  it('heeds the hold of another process after it could not write one itself', () => {
    const dir = folder(); const mine = new FileTurns(dir);
    writeFileSync(dir, '');
    mine.setHold({ code: 'rate', id: 'id', until: 1_000, tries: 1 });
    expect(mine.hold()).toMatchObject({ until: 1_000 });
    rmSync(dir);
    mkdirSync(dir);
    writeFileSync(join(dir, 'hold.json'), JSON.stringify({ code: 'rate', id: 'id', until: 240_000, tries: 2 }));
    expect(mine.hold()).toMatchObject({ until: 240_000 });
  });

  it('keeps the longer of two holds, whichever came last', () => {
    const clock = new SimClock(); const turns = new FileTurns(folder()); const line = new TurnLine(turns, clock);
    const sent = clock.now();
    const until = line.refused('id', 'challenge', sent);
    expect(line.refused('id', 'rate', sent)).toBe(until);
    expect(turns.hold()).toMatchObject({ code: 'challenge', until });
  });

  it('counts refusals that came together as one', async () => {
    const clock = new SimClock(); const turns = new FreeTurns();
    const line = new TurnLine(turns, clock);
    const began = clock.now();
    for (let n = 0; n < 4; n++) line.refused('id', 'rate', began);
    expect(turns.hold()).toMatchObject({ until: began + MINUTE, tries: 1 });
  });

  it('forgets the refusals after a search that went well', async () => {
    const clock = new SimClock(); const dir = folder();
    const { seen, fetcher } = kagi(clock, nth => (nth === 1 || nth === 3 ? refused(429) : page()));
    const client = agent(dir, clock, fetcher);
    await clock.run(client.search({ query: 'a' }));
    expect(new FileTurns(dir).hold()).toMatchObject({ tries: 0 });
    await clock.run(client.search({ query: 'b' }));
    // The second refusal is a first one again: a minute, not two.
    expect(seen[3].at - seen[2].at).toBeLessThan(2 * MINUTE);
  });

  it('tries again some time after a check or a dead login, and at once with another login', async () => {
    for (const [status, body] of [[401, ''], [200, '<form id="challenge-form"></form>']] as const) {
      const clock = new SimClock(); const dir = folder(); let token = 'old-secret';
      const { seen, fetcher } = kagi(clock, nth => (nth === 1 ? new Response(body, { status, headers: { 'content-type': 'text/html' } }) : page()));
      const client = agent(dir, clock, fetcher, { credential: async () => token });
      const code = status === 401 ? 'auth' : 'challenge';
      await expect(clock.run(client.search({ query: 'a' }))).rejects.toMatchObject({ code });
      await expect(clock.run(agent(dir, clock, fetcher, { credential: async () => token }).search({ query: 'b' }))).rejects.toMatchObject({ code });
      expect(seen).toHaveLength(1);
      token = 'new-secret';
      await clock.run(client.search({ query: 'c' }));
      token = 'old-secret';
      clock.time += 3_600_000;
      await clock.run(client.search({ query: 'd' }));
      expect(seen).toHaveLength(3);
    }
  });
});

describe('a search', () => {
  const create = (fetcher: typeof fetch, options = {}) => new KagiClient({ credential: async () => 'test-secret', fetcher, turns: new FreeTurns(), ...options });
  /** A fetcher controlled by deferred promises so concurrency tests never depend on wall-clock timers. */
  function gatedFetcher() {
    const seen = { active: 0, max: 0 };
    const inflight: Array<() => void> = [];
    const waiters: Array<() => void> = [];
    const notify = () => { for (const wake of waiters.splice(0)) wake(); };
    const fetcher = vi.fn(async (url: URL) => {
      seen.active++; seen.max = Math.max(seen.max, seen.active);
      await new Promise<void>(resolve => {
        inflight.push(resolve);
        notify();
      });
      seen.active--;
      return page(`https://example.test/${new URL(url).searchParams.get('q')}`);
    });
    const waitForActive = async (count: number) => {
      while (inflight.length < count) {
        await new Promise<void>(resolve => waiters.push(resolve));
      }
    };
    const releaseWave = () => { for (const resolve of inflight.splice(0)) resolve(); };
    return { fetcher: fetcher as unknown as typeof fetch, calls: fetcher, seen, inflight, waitForActive, releaseWave };
  }

  it('has at most four of its agent under way at once, and waits for a place however many there are', async () => {
    const gate = gatedFetcher();
    const client = create(gate.fetcher);
    const pending = Promise.all(Array.from({ length: 40 }, (_, n) => client.search({ query: `q${n}` })));
    for (let remaining = 40; remaining > 0; remaining -= 4) {
      await gate.waitForActive(Math.min(4, remaining));
      await flushTurns(2);
      expect(gate.seen.active).toBeLessThanOrEqual(4);
      gate.releaseWave();
    }
    const results = await pending;
    expect(results).toHaveLength(40);
    expect(gate.seen.max).toBe(4);
  });

  it('does not count the wait for its turn as time that Kagi took', async () => {
    const clock = new SimClock(); const dir = folder(); const { fetcher } = kagi(clock);
    const client = agent(dir, clock, fetcher, { timeoutMs: 200 });
    const waits: number[] = [];
    const results = await clock.run(Promise.all(Array.from({ length: 20 }, (_, n) => client.search({ query: `q${n}` }, { onWait: () => waits.push(n) }))));
    expect(results[0].waitedMs).toBe(0);
    expect(results[19].waitedMs).toBeGreaterThan(20_000);
    expect(waits.length).toBeGreaterThan(0);
    expect(new Set(waits).size).toBe(waits.length);
  });

  it('stops waiting when its caller cancels', async () => {
    const clock = new SimClock(); const dir = folder(); const { seen, fetcher } = kagi(clock);
    const client = agent(dir, clock, fetcher);
    await clock.run(Promise.all(Array.from({ length: TURNS_KEPT }, (_, n) => client.search({ query: `q${n}` }))));
    const controller = new AbortController();
    const waiting = client.search({ query: 'late' }, { signal: controller.signal });
    controller.abort();
    await expect(clock.run(waiting)).rejects.toMatchObject({ code: 'cancelled' });
    expect(seen).toHaveLength(TURNS_KEPT);
  });

  it('shares one request with an identical search', async () => {
    const gate = gatedFetcher();
    const client = create(gate.fetcher);
    const pending = Promise.all([client.search({ query: 'same' }), client.search({ query: 'same' })]);
    await gate.waitForActive(1);
    await flushTurns(2);
    expect(gate.calls).toHaveBeenCalledTimes(1);
    gate.releaseWave();
    const [first, second] = await pending;
    expect(gate.calls).toHaveBeenCalledTimes(1);
    expect([first.cached, second.cached]).toEqual([false, true]);
  });

  it('frees its place only once however often it is released', async () => {
    const slots = new SearchSlots(1);
    const signal = new AbortController().signal;
    const release = await slots.acquire(signal);
    release(); release();
    const again = await slots.acquire(signal);
    let second = false;
    void slots.acquire(signal).then(() => { second = true; });
    await flushTurns();
    expect(second).toBe(false);
    again();
    await flushTurns();
    expect(second).toBe(true);
  });

  it('frees a waiting place when its caller cancels', async () => {
    const gate = gatedFetcher();
    const client = create(gate.fetcher, { concurrency: 1 });
    const controller = new AbortController();
    const running = client.search({ query: 'a' });
    await gate.waitForActive(1);
    const waiting = client.search({ query: 'b' }, { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
    gate.releaseWave();
    await running;
    const next = client.search({ query: 'c' });
    await gate.waitForActive(1);
    gate.releaseWave();
    await next;
    expect(gate.calls).toHaveBeenCalledTimes(2);
  });
});
