import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeAccountBackend } from '../src/backends/claude';
import { accountAuthRequired, BackendError, UsageLookupError, type SubscriptionBackend } from '../src/backends/contract';
import { BACKENDS } from '../src/backends/registry';
import type { JsonRecord } from '../src/json';
import { pendingResponse } from '../src/protocol/pending';
import { EMPTY_OUTPUT, type ResponsesBody } from '../src/protocol/types';
import { responseObject, streamResponse } from '../src/protocol/output';
import { AutoFailover } from '../src/router/auto-failover';
import { DEFAULT_POLICY, SmartRouter } from '../src/router/smart-route';
import { UsagePoller } from '../src/router/usage-poller';
import { anthropicFixture, anthropicStream, limitHeaders, say } from './anthropic-fixture';
import { AUTH_HEADERS, fixtureRouter } from './support';

const AUTO = 'auto-claude-opus-5-5';
async function setup(heartbeatMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'auto-auth-'));
  const providers = [anthropicFixture(), anthropicFixture()];
  const rows = providers.map((provider, i) => createClaudeAccountBackend({ ...provider.options(), configDir: join(dir, `profile-${i}`), prefix: `auth${i}`, label: `Fixture ${i}`, expectedEmail: 'work@example.com', expectedOrg: 'org_work', models: ['claude-opus-5-5'] }));
  (BACKENDS as SubscriptionBackend[]).push(...rows.map(row => row.backend));
  const candidates = rows.map((row, i) => ({ slug: Object.keys(row.backend.models)[0]!, usage: `fixture-${i}`, tier: 'work' as const }));
  await writeFile(join(dir, 'usage-snapshots.json'), JSON.stringify(Object.fromEntries(candidates.map(c => [c.usage, {
    updatedAt: Date.now() / 1000, windows: [{ name: 'weekly', used: 0, resetsAt: null, minutes: 10080 }],
  }]))));
  const poller = new UsagePoller({}, dir);
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [AUTO]: candidates } }, () => poller.snapshots());
  const routing = { router, authFailed: (id: string) => poller.markAuthFailure(id), refreshUsage: undefined as (() => Promise<void>) | undefined };
  const app = await fixtureRouter({ autoRouting: routing, heartbeatMs });
  return { app, providers, rows, candidates, poller, routing, async close() {
    await app.close();
    for (const row of rows) (BACKENDS as SubscriptionBackend[]).splice(BACKENDS.indexOf(row.backend), 1);
    for (const provider of providers) provider.stop();
    await rm(dir, { recursive: true, force: true });
  } };
}
const post = (app: Awaited<ReturnType<typeof fixtureRouter>>, body: unknown) => fetch(app.url('/v1/responses'), { method: 'POST', headers: AUTH_HEADERS, body: JSON.stringify(body) });

for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: exhausted included budgets use preferred paid credits and immediately return to included allowance`, async () => {
  const f = await setup();
  try {
    const configured = f.routing.router.config.routes[AUTO]!;
    configured[0]!.creditWeight = 1; configured[1]!.creditWeight = 2;
    for (const snapshot of Object.values(f.poller.snapshots())) {
      snapshot!.windows[0]!.used = 1; snapshot!.overage = true;
      snapshot!.credits = { enabled: true, used: 0, limit: null, currency: 'USD', observedAt: Date.now() / 1000, resetsAt: null };
    }
    f.providers[0]!.state.reply = () => say('INCLUDED_AGAIN');
    f.providers[1]!.state.reply = () => say('PREFERRED_PAID');
    const invoke = async () => {
      const body = { model: AUTO, input: 'continue', prompt_cache_key: 'paid-warm', stream: transport === 'sse' };
      return transport === 'ws' ? JSON.stringify(await socketTurn(f.app, body)) : (await post(f.app, body)).text();
    };
    expect(await invoke()).toContain('PREFERRED_PAID');
    f.poller.snapshots()['fixture-0']!.windows[0]!.used = 0.2;
    expect(await invoke()).toContain('INCLUDED_AGAIN');
    expect(f.providers.map(provider => provider.messages().length)).toEqual([1, 1]);
  } finally { await f.close(); }
});

for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: quota refusal at the last fraction moves to another account without invalidating login`, async () => {
  const f = await setup();
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.windows[0]!.used = 0.9999;
    f.providers[0]!.state.reply = () => new Response('{}', { status: 429, headers: limitHeaders(Math.floor(Date.now() / 1000) + 3600) });
    f.providers[1]!.state.reply = () => say('LAST_FRACTION_RECOVERED');
    const body = { model: AUTO, input: 'continue', stream: transport === 'sse' };
    const result = transport === 'ws' ? JSON.stringify(await socketTurn(f.app, body)) : await (await post(f.app, body)).text();
    expect(result).toContain('LAST_FRACTION_RECOVERED');
    expect(f.providers.map(provider => provider.messages().length)).toEqual([1, 1]);
    expect(f.poller.snapshots()['fixture-0']!.blocked).toBeUndefined();
    expect(f.routing.router.resolve(AUTO).scores[0]!.reason).toBe('provider usage limit reached');
  } finally { await f.close(); }
});
function events(text: string): JsonRecord[] {
  return text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)) as JsonRecord);
}
async function socketTurn(app: Awaited<ReturnType<typeof fixtureRouter>>, body: ResponsesBody): Promise<JsonRecord[]> {
  const Socket = WebSocket as unknown as { new(url: string, options: { headers: Record<string, string> }): WebSocket };
  const ws = new Socket(app.url('/v1/responses').replace('http:', 'ws:'), { headers: AUTH_HEADERS });
  const seen: JsonRecord[] = [];
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket timeout')), 3000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'response.create', ...body }));
      ws.onerror = () => { clearTimeout(timer); reject(new Error('socket failed')); };
      ws.onmessage = event => {
        const parsed = JSON.parse(String(event.data)) as JsonRecord; seen.push(parsed);
        if (['response.completed', 'response.failed', 'error'].includes(String(parsed.type))) { clearTimeout(timer); resolve(seen); }
      };
    });
  } finally { ws.close(); }
}

for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: a warm account's revoked login fails over with full tool history, then stays on the healthy login`, async () => {
  const f = await setup();
  try {
    f.providers[0]!.state.reply = () => anthropicStream([{ type: 'tool_use', id: 'read-1', name: 'read', input: {} }], 'tool_use');
    const tools = [{ type: 'function' as const, name: 'read', parameters: { type: 'object', properties: {} } }];
    const initial = await (await post(f.app, { model: AUTO, input: 'original question', tools, prompt_cache_key: 'warm' })).json() as JsonRecord;
    f.providers[0]!.state.reply = () => new Response('{}', { status: 401 });
    f.providers[0]!.state.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    f.providers[1]!.state.reply = () => say('RECOVERED');
    const body: ResponsesBody = { model: AUTO, previous_response_id: String(initial.id), input: [{ type: 'function_call_output', call_id: 'read-1', output: 'file contents' }], tools, prompt_cache_key: 'warm' };
    let serialized: string;
    if (transport === 'ws') serialized = JSON.stringify(await socketTurn(f.app, body));
    else {
      const result = await post(f.app, { ...body, stream: transport === 'sse' });
      expect(result.status).toBe(200);
      const text = await result.text(); serialized = transport === 'sse' ? JSON.stringify(events(text)) : text;
    }
    expect(serialized).toContain('RECOVERED');
    expect(serialized).not.toContain('response.failed');
    const replay = JSON.stringify(f.providers[1]!.messages()[0]!.body);
    expect(replay).toContain('original question'); expect(replay).toContain('file contents'); expect(replay).toContain('read-1');
    const failedCalls = f.providers[0]!.messages().length;
    await post(f.app, { model: AUTO, input: 'next', prompt_cache_key: 'warm' }).then(response => response.text());
    expect(f.providers[0]!.messages()).toHaveLength(failedCalls);
    expect(f.providers[1]!.messages()).toHaveLength(2);
  } finally { await f.close(); }
});

test('explicit account choices do not fall back; all broken auto accounts are bounded and skipped on later requests', async () => {
  const f = await setup();
  try {
    for (const provider of f.providers) {
      provider.state.profile = () => new Response('{}', { status: 401 });
      provider.state.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    expect((await post(f.app, { model: f.candidates[0]!.slug, input: 'explicit' })).status).toBe(400);
    expect(f.providers[1]!.state.seen).toHaveLength(0);
    expect((await post(f.app, { model: AUTO, input: 'auto' })).status).toBe(400);
    expect(f.providers.map(p => p.state.refreshes)).toEqual([2, 1]);
    const calls = f.providers.map(p => p.state.seen.length);
    const later = await post(f.app, { model: AUTO, input: 'later' });
    expect(await later.text()).toContain('No eligible account');
    expect(f.providers.map(p => p.state.seen.length)).toEqual(calls);
  } finally { await f.close(); }
});

test('an authentication refusal after streamed reasoning quarantines the account without replaying that turn', async () => {
  const f = await setup();
  try {
    f.providers[0]!.state.reply = () => new Response([
      { type: 'message_start', message: { usage: {} } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'already visible' } },
      { type: 'error', error: { type: 'authentication_error', message: 'revoked' } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    const result = events(await (await post(f.app, { model: AUTO, input: 'hello', stream: true })).text());
    expect(result.filter(event => event.type === 'response.reasoning_summary_text.delta')).toHaveLength(1);
    expect(result.at(-1)?.type).toBe('response.failed');
    expect(f.providers[0]!.messages()).toHaveLength(1); expect(f.providers[1]!.messages()).toHaveLength(0);
    await post(f.app, { model: AUTO, input: 'next' }).then(response => response.text());
    expect(f.providers[1]!.messages()).toHaveLength(1);
  } finally { await f.close(); }
});

test('reasoning or tools already exposed, cancellation and invalid prompts never replay on another account', async () => {
  const f = await setup();
  try {
    const failover = new AutoFailover(f.routing);
    const body: ResponsesBody = { model: f.candidates[0]!.slug, input: [] };
    failover.track(body, AUTO);
    const seen: JsonRecord[] = [];
    let attempts = 0;
    await expect(pendingResponse(body, (signal, sink) => failover.run(body, signal, async () => {
      attempts++; sink.reasoning?.('thinking'); throw accountAuthRequired('revoked');
    }, () => seen.some(event => event.type === 'response.reasoning_summary_text.delta')), new AbortController().signal, e => seen.push(e))).rejects.toThrow('revoked');
    expect(attempts).toBe(1); expect(seen.filter(e => e.type === 'response.reasoning_summary_text.delta')).toHaveLength(1);
    const next: ResponsesBody = { model: f.candidates[1]!.slug, input: [] }; failover.track(next, AUTO);
    await expect(failover.run(next, undefined, async () => { throw new BackendError('bad prompt'); })).rejects.toThrow('bad prompt');
    expect(f.poller.snapshots()['fixture-1']?.blocked).toBeUndefined();
    const controller = new AbortController(); controller.abort();
    await expect(failover.run(next, controller.signal, async () => responseObject(next, EMPTY_OUTPUT))).rejects.toThrow();
  } finally { await f.close(); }
});

test('usage polling quarantines failed auth across restarts, preserves it over newer usage, then recovers without restarting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-auth-'));
  let broken = true, finish: (() => void) | undefined;
  const source = { team: { kind: 'claude' as const, configDir: '/fixture', routerSnapshot: 'team.json' } };
  const readUsage = async () => {
    if (broken) throw accountAuthRequired('revoked');
    return { seven_day: { utilization: 10, resets_at: new Date(Date.now() + 86400000).toISOString() } };
  };
  try {
    const poller = new UsagePoller(source, dir, 1000, { readClaudeUsage: readUsage });
    await poller.poll(); expect(poller.snapshots().team?.blocked).toBe('authentication required');
    await Bun.write(join(dir, 'team.json'), JSON.stringify({ updated_at: Date.now() / 1000 + 10, seven_day: { used_percent: 1 } }));
    const restored = new UsagePoller(source, dir, 1000, { readClaudeUsage: readUsage });
    expect(restored.snapshots().team?.blocked).toBe('authentication required');
    broken = false; await restored.poll(); expect(restored.snapshots().team?.blocked).toBeUndefined();
    const raced = new UsagePoller(source, dir, 1000, { readClaudeUsage: async () => {
      await new Promise<void>(resolve => { finish = resolve; }); return readUsage();
    } });
    const flight = raced.poll(); raced.markAuthFailure('team'); finish!(); await flight;
    expect(raced.snapshots().team?.blocked).toBe('authentication required');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: native GPT 401 skips the rejected account after its own refresh attempt`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-gpt-auth-'));
  const jwt = (value: unknown) => 'fixture.' + Buffer.from(JSON.stringify(value)).toString('base64url') + '.fixture';
  await Bun.write(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: jwt({ exp: Date.now() / 1000 + 3600 }), id_token: jwt({ email: 'team@example.com' }), account_id: 'team' } }));
  await Bun.write(join(dir, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', visibility: 'list' }] }));
  const candidates = [{ slug: 'team-gpt-6.1-sol', usage: 'team', tier: 'work' as const }, { slug: 'gpt-6.1-sol', usage: 'personal', tier: 'personal' as const }];
  await writeFile(join(dir, 'usage-snapshots.json'), JSON.stringify(Object.fromEntries(candidates.map(c => [c.usage, {
    updatedAt: Date.now() / 1000, windows: [{ name: 'weekly', used: 0, resetsAt: null, minutes: 10080 }],
  }]))));
  const poller = new UsagePoller({}, dir);
  const model = 'auto-gpt-6.1-sol';
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [model]: candidates } }, () => poller.snapshots());
  let refreshes = 0; const requests: string[] = [];
  const app = await fixtureRouter({
    autoRouting: { router, authFailed: id => poller.markAuthFailure(id) },
    secondaryAccount: { home: dir, prefix: 'team', binary: 'unused', refresh: async () => { refreshes++; throw accountAuthRequired('revoked'); } },
    upstreamFetch: async (_url, init) => {
      const account = new Headers(init.headers).get('chatgpt-account-id')!; requests.push(account);
      if (account === 'team') return new Response('{}', { status: 401 });
      const body = JSON.parse(String(init.body)) as ResponsesBody;
      const response = responseObject(body, { ...EMPTY_OUTPUT, text: 'GPT_RECOVERED' });
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  try {
    const result = transport === 'ws' ? JSON.stringify(await socketTurn(app, { model, input: 'hello' }))
      : await (await post(app, { model, input: 'hello', stream: transport === 'sse' })).text();
    expect(result).toContain('GPT_RECOVERED'); expect(refreshes).toBe(1); expect(requests).toEqual(['team', 'fixture-account']);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('an auth notification receives only the account id, once per incident', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-notify-'));
  const file = join(dir, 'notifications');
  const recoveredFile = join(dir, 'recovered');
  const source = { team: { kind: 'claude' as const, configDir: '/fixture' } };
  try {
    const poller = new UsagePoller(source, dir, 1000, {
      readClaudeUsage: async () => ({ seven_day: { utilization: 1 } }),
      authFailureCommand: [process.execPath, '-e', 'require("node:fs").appendFileSync(Bun.argv[1], Bun.argv[2]+"\\n")', file],
      authRecoveryCommand: [process.execPath, '-e', 'require("node:fs").appendFileSync(Bun.argv[1], Bun.argv[2]+"\\n")', recoveredFile],
    });
    poller.markAuthFailure('team'); poller.markAuthFailure('team');
    for (let n = 0; n < 100 && !await Bun.file(file).exists(); n++) await Bun.sleep(5);
    expect(await Bun.file(file).text()).toBe('team\n');
    await poller.poll(); poller.markAuthFailure('team');
    for (let n = 0; n < 100 && (await Bun.file(file).text()).split('\n').length < 3; n++) await Bun.sleep(5);
    expect(await Bun.file(file).text()).toBe('team\nteam\n');
    for (let n = 0; n < 100 && !await Bun.file(recoveredFile).exists(); n++) await Bun.sleep(5);
    expect(await Bun.file(recoveredFile).text()).toBe('team\n');
  } finally { await rm(dir, { recursive: true, force: true }); }
});


for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: parallel auto work moves before spending the last reserved room`, async () => {
  const f = await setup();
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const firstEntered = new Promise<void>(resolve => { entered = resolve; });
  try {
    const first = f.poller.snapshots()['fixture-0']!;
    first.windows[0]!.used = 0.975; first.overage = true;
    f.poller.snapshots()['fixture-1']!.windows[0]!.used = 0.98;
    f.providers[0]!.state.reply = async () => {
      entered!(); await new Promise<void>(resolve => { release = resolve; }); return say('FIRST');
    };
    f.providers[1]!.state.reply = () => say('ELASTIC');
    const invoke = async (key: string) => transport === 'ws'
      ? JSON.stringify(await socketTurn(f.app, { model: AUTO, input: 'hello', prompt_cache_key: key }))
      : (await post(f.app, { model: AUTO, input: 'hello', stream: transport === 'sse', prompt_cache_key: key })).text();
    const active = invoke('same-conversation');
    await firstEntered;
    const next = await invoke('same-conversation');
    expect(next).toContain('ELASTIC');
    expect(f.providers[0]!.messages()).toHaveLength(1);
    release!(); await active;
  } finally { release?.(); await f.close(); }
});

for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: no safe allowance stops locally without a paid fallback`, async () => {
  const f = await setup();
  try {
    for (const snap of Object.values(f.poller.snapshots())) { snap!.windows[0]!.used = 1; snap!.overage = true; }
    const result = transport === 'ws' ? JSON.stringify(await socketTurn(f.app, { model: AUTO, input: 'hello' }))
      : await (await post(f.app, { model: AUTO, input: 'hello', stream: transport === 'sse' })).text();
    expect(result).toContain('No eligible account');
    expect(f.providers.map(p => p.messages().length)).toEqual([0, 0]);
  } finally { await f.close(); }
});


for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: completed tool-loop reserves refresh quota instead of refusing healthy accounts`, async () => {
  const f = await setup();
  try {
    for (const candidate of f.candidates) for (let n = 0; n < 50; n++) f.routing.router.reserve(candidate.slug)();
    let refreshes = 0;
    f.routing.refreshUsage = async () => {
      refreshes++;
      for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.updatedAt = Date.now() / 1000 + 1;
    };
    f.providers[0]!.state.reply = () => say('RESERVES_RECOVERED');
    const result = transport === 'ws' ? JSON.stringify(await socketTurn(f.app, { model: AUTO, input: 'continue after tools' }))
      : await (await post(f.app, { model: AUTO, input: 'continue after tools', stream: transport === 'sse' })).text();
    expect(result).toContain('RESERVES_RECOVERED');
    expect(refreshes).toBe(1);
    expect(f.providers[0]!.messages()).toHaveLength(1);
    expect(f.providers[1]!.messages()).toHaveLength(0);
  } finally { await f.close(); }
});

test('cancelled reservation wait never dispatches, and a fresh poll cannot erase active work', async () => {
  const f = await setup();
  try {
    for (const candidate of f.candidates) for (let n = 0; n < 50; n++) f.routing.router.reserve(candidate.slug);
    f.routing.refreshUsage = async () => {
      for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.updatedAt = Date.now() / 1000 + 1;
    };
    const failover = new AutoFailover(f.routing);
    const body: ResponsesBody = { model: f.candidates[0]!.slug, input: [] };
    failover.track(body, AUTO);
    const controller = new AbortController();
    const pending = failover.run(body, controller.signal, async () => { throw new Error('must not dispatch'); });
    setTimeout(() => controller.abort(new Error('cancel queued request')), 10);
    await expect(pending).rejects.toThrow('cancel queued request');
    expect(f.routing.router.resolve(AUTO).scores.every(s => !s.usable)).toBe(true);
    expect(f.providers.map(p => p.messages().length)).toEqual([0, 0]);
  } finally { await f.close(); }
});

test('many concurrent recovery reads share one provider poll', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'admission-poll-'));
  let reads = 0, release: (() => void) | undefined;
  const poller = new UsagePoller({ team: { kind: 'claude', configDir: '/fixture' } }, dir, 60000, {
    readClaudeUsage: async () => {
      reads++;
      await new Promise<void>(resolve => { release = resolve; });
      return { seven_day: { utilization: 10 } };
    },
  });
  try {
    const pending = Array.from({ length: 50 }, () => poller.refreshForAdmission());
    expect(reads).toBe(1);
    release!(); await Promise.all(pending);
    await poller.refreshForAdmission();
    expect(reads).toBe(1);
  } finally { release?.(); await rm(dir, { recursive: true, force: true }); }
});

test('parallel admission waits for room, resumes after verification, and never oversubscribes', async () => {
  const f = await setup();
  const releases: Array<() => void> = [];
  try {
    const candidate = f.candidates[0]!;
    f.routing.router.config.routes[AUTO] = [candidate];
    const snapshot = f.poller.snapshots()[candidate.usage]!;
    snapshot.windows[0]!.used = 0.96;
    snapshot.overage = true;
    f.routing.refreshUsage = async () => { snapshot.updatedAt = Date.now() / 1000 + 0.001; };
    const failover = new AutoFailover(f.routing);
    let active = 0, peak = 0, dispatched = 0;
    const jobs = Array.from({ length: 3 }, () => {
      const body: ResponsesBody = { model: candidate.slug, input: [] };
      failover.track(body, AUTO);
      return failover.run(body, undefined, async () => {
        dispatched++; peak = Math.max(peak, ++active);
        await new Promise<void>(resolve => { releases.push(resolve); });
        active--; return responseObject(body, EMPTY_OUTPUT);
      });
    });
    for (let n = 0; n < 100 && dispatched < 2; n++) await Bun.sleep(5);
    expect(dispatched).toBe(2);
    releases[0]!();
    for (let n = 0; n < 300 && dispatched < 3; n++) await Bun.sleep(5);
    expect(dispatched).toBe(3);
    expect(peak).toBe(2);
    releases.forEach(release => release());
    await Promise.all(jobs);
  } finally { releases.forEach(release => release()); await f.close(); }
});


test('native quota response fails over; a throughput 429 does not invalidate quota or login', async () => {
  const f = await setup();
  try {
    const failover = new AutoFailover(f.routing);
    const body: ResponsesBody = { model: f.candidates[0]!.slug, input: [] };
    failover.track(body, AUTO);
    let attempts = 0;
    const result = await failover.run(body, undefined, async () => ++attempts === 1
      ? Response.json({ error: { type: 'usage_limit_reached' } }, { status: 429 }) : new Response('QUOTA_RECOVERED'));
    expect(await result.text()).toBe('QUOTA_RECOVERED');
    expect(attempts).toBe(2);
    expect(f.poller.snapshots()['fixture-0']!.blocked).toBeUndefined();
    const next: ResponsesBody = { model: f.candidates[1]!.slug, input: [] };
    failover.track(next, AUTO);
    const throttled = await failover.run(next, undefined, async () => Response.json({ error: { type: 'slow_down' } }, { status: 429 }));
    expect(throttled.status).toBe(429);
    await throttled.body?.cancel();
    expect(f.routing.router.resolve(AUTO).scores[1]!.usable).toBe(true);
  } finally { await f.close(); }
});

test('a running request lasting over two minutes does not fail queued admission', async () => {
  let now = Date.now() / 1000;
  const snapshot = { updatedAt: now, windows: [{ name: 'weekly', used: 0.9999, resetsAt: null, minutes: 10080 }] };
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [AUTO]: [{ slug: 'fixture', usage: 'team', tier: 'work' }] } }, () => ({ team: snapshot }), () => now);
  const finish = router.reserve('fixture');
  const failover = new AutoFailover({ router, authFailed: () => {}, refreshUsage: async () => { snapshot.updatedAt = now; } });
  const clock = spyOn(Date, 'now').mockImplementation(() => now * 1000);
  const controller = new AbortController();
  try {
    const pending = failover.select(AUTO, undefined, controller.signal);
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await Bun.sleep(10);
    now += 121;
    // The old one-second poll would now turn still-running work into a terminal busy error.
    await Bun.sleep(1100);
    expect(settled).toBe(false);
    finish();
    now++;
    expect((await pending).scores[0]!.usable).toBe(true);
  } finally { clock.mockRestore(); controller.abort(); }
});

test('queued callers retain arrival order when a middle waiter is cancelled', async () => {
  let now = Date.now() / 1000;
  const snapshot = { updatedAt: now, windows: [{ name: 'weekly', used: 0.9999, resetsAt: null, minutes: 10080 }] };
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [AUTO]: [{ slug: 'fixture', usage: 'team', tier: 'work' }] } }, () => ({ team: snapshot }), () => now);
  const finish = router.reserve('fixture');
  const failover = new AutoFailover({ router, authFailed: () => {}, refreshUsage: async () => { snapshot.updatedAt = ++now; } });
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const order: number[] = [];
  const jobs = controllers.map((controller, i) => {
    const body: ResponsesBody = { model: 'fixture', input: [] };
    failover.track(body, AUTO);
    return failover.run(body, controller.signal, async () => { order.push(i); return responseObject(body, EMPTY_OUTPUT); });
  });
  try {
    controllers[1]!.abort(new Error('cancel middle'));
    await expect(jobs[1]!).rejects.toThrow('cancel middle');
    await Bun.sleep(10);
    finish();
    await Promise.all([jobs[0], jobs[2], jobs[3]]);
    expect(order).toEqual([0, 2, 3]);
  } finally { controllers.forEach(controller => controller.abort()); }
});

test('SSE admission opens progress before capacity clears and dispatches exactly once', async () => {
  const f = await setup(5);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.windows[0]!.used = 0.9999;
    const finish = f.candidates.map(candidate => f.routing.router.reserve(candidate.slug));
    f.routing.refreshUsage = async () => { for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.updatedAt = Date.now() / 1000 + 0.001; };
    f.providers[0]!.state.reply = () => say('QUEUED_THEN_DISPATCHED');
    const response = await fetch(f.app.url('/v1/responses'), { method: 'POST', headers: AUTH_HEADERS, signal: controller.signal, body: JSON.stringify({ model: AUTO, input: 'queued', stream: true }) });
    const reader = response.body!.getReader();
    let text = '';
    while (!text.includes('response.in_progress')) text += new TextDecoder().decode((await reader.read()).value);
    expect(f.providers.map(p => p.messages().length)).toEqual([0, 0]);
    finish.forEach(done => done());
    for (;;) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
    expect(text).toContain('QUEUED_THEN_DISPATCHED');
    expect(text).not.toContain('response.failed');
    expect(f.providers.map(p => p.messages().length)).toEqual([1, 0]);
  } finally { clearTimeout(timer); controller.abort(); await f.close(); }
});

test('Stop interrupts queued WebSocket admission before any provider work', async () => {
  const f = await setup(5);
  const Socket = WebSocket as unknown as { new(url: string, options: { headers: Record<string, string> }): WebSocket };
  const ws = new Socket(f.app.url('/v1/responses').replace('http:', 'ws:'), { headers: AUTH_HEADERS });
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.windows[0]!.used = 0.9999;
    f.candidates.forEach(candidate => f.routing.router.reserve(candidate.slug));
    f.routing.refreshUsage = async () => {};
    const seen: JsonRecord[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('queued Stop timed out')), 2000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'response.create', model: AUTO, input: 'queued' }));
      ws.onmessage = event => {
        const value = JSON.parse(String(event.data)) as JsonRecord; seen.push(value);
        if (value.type === 'response.created') ws.send(JSON.stringify({ type: 'response.interrupt', response_id: (value.response as JsonRecord).id }));
        if (value.type === 'response.incomplete') { clearTimeout(timer); resolve(); }
      };
    });
    expect(seen.some(event => event.type === 'response.interrupt.accepted')).toBe(true);
    expect(f.providers.map(p => p.messages().length)).toEqual([0, 0]);
  } finally { ws.close(); await f.close(); }
});

for (const transport of ['sse', 'ws', 'ws-stop'] as const) test(`GPT ${transport}: queued admission keeps progress and supports dispatch or Stop`, async () => {
  let now = Date.now() / 1000, calls = 0;
  const model = 'auto-gpt-6.1-sol';
  const snapshot = { updatedAt: now, windows: [{ name: 'weekly', used: 0.9999, resetsAt: null, minutes: 10080 }] };
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [model]: [{ slug: 'gpt-6.1-sol', usage: 'personal', tier: 'work' }] } }, () => ({ personal: snapshot }), () => now);
  const finish = router.reserve('gpt-6.1-sol');
  const app = await fixtureRouter({
    heartbeatMs: 5,
    autoRouting: { router, authFailed: () => {}, refreshUsage: async () => { snapshot.updatedAt = ++now; } },
    upstreamFetch: async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init.body)) as ResponsesBody;
      const response = responseObject(body, { ...EMPTY_OUTPUT, text: 'GPT_QUEUE_RECOVERED' });
      return streamResponse(response);
    },
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  let ws: WebSocket | undefined;
  try {
    let seen: JsonRecord[];
    if (transport === 'sse') {
      const response = await fetch(app.url('/v1/responses'), { method: 'POST', headers: AUTH_HEADERS, signal: controller.signal, body: JSON.stringify({ model, input: 'queued', stream: true }) });
      const reader = response.body!.getReader();
      let text = '';
      while (!text.includes('response.in_progress')) text += new TextDecoder().decode((await reader.read()).value);
      expect(calls).toBe(0);
      finish();
      for (;;) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
      seen = events(text);
    } else {
      seen = [];
      const Socket = WebSocket as unknown as { new(url: string, options: { headers: Record<string, string> }): WebSocket };
      const socket = ws = new Socket(app.url('/v1/responses').replace('http:', 'ws:'), { headers: AUTH_HEADERS });
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new Error('queued GPT timed out'));
        controller.signal.addEventListener('abort', abort, { once: true });
        socket.onopen = () => socket.send(JSON.stringify({ type: 'response.create', model, input: 'queued' }));
        socket.onmessage = event => {
          const value = JSON.parse(String(event.data)) as JsonRecord; seen.push(value);
          if (value.type === 'response.in_progress') {
            expect(calls).toBe(0);
            if (transport === 'ws-stop') socket.send(JSON.stringify({ type: 'response.interrupt', response_id: (value.response as JsonRecord).id }));
            else finish();
          }
          if (['response.completed', 'response.incomplete', 'error', 'response.failed'].includes(String(value.type))) {
            controller.signal.removeEventListener('abort', abort); resolve();
          }
        };
      });
      expect(seen.at(-1)?.response).toMatchObject({ id: (seen.find(event => event.type === 'response.created')?.response as JsonRecord).id });
    }
    expect(calls).toBe(transport === 'ws-stop' ? 0 : 1);
    expect(seen.at(-1)?.type).toBe(transport === 'ws-stop' ? 'response.incomplete' : 'response.completed');
    if (transport !== 'ws-stop') expect(JSON.stringify(seen)).toContain('GPT_QUEUE_RECOVERED');
  } finally { clearTimeout(timer); controller.abort(); ws?.close(); await app.close(); }
});

for (const transport of ['http', 'sse', 'ws'] as const) test(`${transport}: a throttled usage endpoint dispatches at once on last observed usage`, async () => {
  const f = await setup(10);
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.updatedAt -= 600;
    let refreshes = 0;
    f.routing.refreshUsage = async () => { refreshes++; };
    for (const provider of f.providers) provider.state.reply = () => say('STALE_USAGE_DISPATCHED');
    const started = Date.now();
    const body = { model: AUTO, input: 'continue during telemetry outage', stream: transport === 'sse' };
    const result = transport === 'ws' ? JSON.stringify(await socketTurn(f.app, body)) : await (await post(f.app, body)).text();
    expect(result).toContain('STALE_USAGE_DISPATCHED');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(f.providers.reduce((n, p) => n + p.messages().length, 0)).toBe(1);
  } finally { await f.close(); }
});

test('Stop cancels a stale-usage queue without dispatching or treating it as paid allowance', async () => {
  const f = await setup();
  const controller = new AbortController();
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) {
      snapshot!.updatedAt -= 600; snapshot!.overage = true;
    }
    f.routing.router.config.routes[AUTO]!.forEach(c => { c.creditWeight = 1; });
    f.routing.refreshUsage = async () => {};
    const failover = new AutoFailover(f.routing, 150_000, 60_000); // an explicit hold window, to exercise Stop
    const pending = failover.select(AUTO, undefined, controller.signal);
    setTimeout(() => controller.abort(new Error('stop waiting for usage')), 10);
    await expect(pending).rejects.toThrow('stop waiting for usage');
    expect(f.providers.map(p => p.messages().length)).toEqual([0, 0]);
    expect(f.routing.router.resolve(AUTO).scores.some(s => s.paid)).toBe(false);
    // Real exhaustion remains terminal, as does a missing refresh mechanism.
    for (const snapshot of Object.values(f.poller.snapshots())) {
      snapshot!.updatedAt = Date.now() / 1000; snapshot!.windows[0]!.used = 1; snapshot!.overage = false;
    }
    await expect(failover.select(AUTO)).rejects.toThrow('No eligible account');
  } finally { controller.abort(); await f.close(); }
});

test('usage polling respects per-account backoff and Retry-After across concurrent chats, then recovers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-backoff-'));
  let now = Date.now(), broken = true, reads = 0, healthyReads = 0;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const poller = new UsagePoller({ team: { kind: 'claude', configDir: '/fixture' }, healthy: { kind: 'claude', configDir: '/healthy' } }, dir, 60000, {
    readClaudeUsage: async config => {
      if (config === '/healthy') healthyReads++;
      else { reads++; if (broken) throw new UsageLookupError(429, '60'); }
      return { seven_day: { utilization: 10 } };
    },
  });
  try {
    await poller.poll();
    now += 5000;
    await Promise.all(Array.from({ length: 50 }, () => poller.refreshForAdmission()));
    expect(reads).toBe(1); expect(healthyReads).toBe(2);
    expect(poller.snapshots().team).toBeUndefined();
    broken = false; now += 55000;
    await poller.refreshForAdmission();
    expect(reads).toBe(2);
    expect(poller.snapshots().team?.windows[0]?.used).toBe(0.1);
    // A success clears old failure backoff immediately.
    now += 5000; await poller.refreshForAdmission(); expect(reads).toBe(3);
  } finally { clock.mockRestore(); await rm(dir, { recursive: true, force: true }); }
});

test('Retry-After zero uses exponential backoff rather than immediately hammering the usage endpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-zero-backoff-'));
  let now = Date.now(), reads = 0;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const poller = new UsagePoller({ team: { kind: 'claude', configDir: '/fixture' } }, dir, 60000, {
    readClaudeUsage: async () => { reads++; throw new UsageLookupError(429, '0'); },
  });
  try {
    await poller.poll(); await poller.poll(); expect(reads).toBe(1);
    now += 5000; await poller.poll(); expect(reads).toBe(1);
    now += 55000; await poller.poll(); expect(reads).toBe(2);
    now += 5000; await poller.poll(); expect(reads).toBe(2);
    now += 115000; await poller.poll(); expect(reads).toBe(3);
    expect(poller.snapshots().team).toBeUndefined();
  } finally { clock.mockRestore(); await rm(dir, { recursive: true, force: true }); }
});


test('persistent telemetry failure dispatches on last observed usage after the short wait', async () => {
  const f = await setup();
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) snapshot!.updatedAt = 0;
    f.routing.refreshUsage = async () => {};
    const failover = new AutoFailover(f.routing, 5000, 20);
    let attempts = 0;
    const requests = Array.from({ length: 3 }, () => {
      const body: ResponsesBody = { model: AUTO, input: [] };
      failover.track(body, AUTO);
      return failover.run(body, undefined, async () => { attempts++; });
    });
    const outcomes = await Promise.allSettled(requests);
    expect(outcomes.every(result => result.status === 'fulfilled')).toBe(true);
    expect(attempts).toBe(3);
  } finally { await f.close(); }
});

test('stale telemetry never dispatches to an account whose last reading is spent', async () => {
  const f = await setup();
  try {
    for (const snapshot of Object.values(f.poller.snapshots())) { snapshot!.updatedAt = 0; snapshot!.windows[0]!.used = 1; snapshot!.windows[0]!.resetsAt = Date.now() / 1000 + 3600; }
    f.routing.refreshUsage = async () => {};
    const failover = new AutoFailover(f.routing, 100, 20);
    let attempts = 0;
    const body: ResponsesBody = { model: AUTO, input: [] };
    failover.track(body, AUTO);
    const outcome = await Promise.allSettled([failover.run(body, undefined, async () => { attempts++; })]);
    expect(outcome[0]!.status).toBe('rejected');
    expect(attempts).toBe(0);
  } finally { await f.close(); }
});

test('a rate-limited Claude usage endpoint probes inference limits instead of freezing on stale data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-probe-'));
  const source = { team: { kind: 'claude' as const, configDir: '/fixture', routerSnapshot: 'team.json' } };
  let probes = 0;
  try {
    const poller = new UsagePoller(source, dir, 1000, {
      readClaudeUsage: async () => { throw new UsageLookupError(429, null); },
      probeClaudeLimits: async () => {
        probes++;
        await Bun.write(join(dir, 'team.json'), JSON.stringify({ updated_at: Date.now() / 1000, overage_status: 'allowed', seven_day: { used_percent: 99, window_minutes: 10080, resets_at: Date.now() / 1000 + 3600 } }));
        return true;
      },
    });
    await poller.poll();
    expect(probes).toBe(1);
    expect(poller.snapshots().team?.windows.find(w => w.name === 'seven_day')?.used).toBe(0.99);
    expect(poller.snapshots().team?.overage).toBe(true);
    await poller.poll(); // backoff and probe throttle: no probe storm
    expect(probes).toBe(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('hosted tools on an auto route prefer a native OpenAI account; only a forced one is required', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-hosted-'));
  const provider = anthropicFixture();
  const row = createClaudeAccountBackend({ ...provider.options(), configDir: join(dir, 'profile'), prefix: 'hosted', label: 'Fixture', expectedEmail: 'work@example.com', expectedOrg: 'org_work', models: ['claude-opus-5-5'] });
  (BACKENDS as SubscriptionBackend[]).push(row.backend);
  const local = Object.keys(row.backend.models)[0]!;
  const model = 'auto-gpt-6.1-sol';
  const at = Date.now() / 1000;
  // The local candidate has far more headroom, so plain requests prefer it.
  const snapshots = { native: { updatedAt: at, windows: [{ name: 'weekly', used: 0.8, resetsAt: null, minutes: 10080 }] }, local: { updatedAt: at, windows: [{ name: 'weekly', used: 0, resetsAt: null, minutes: 10080 }] } };
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [model]: [{ slug: 'gpt-6.1-sol', usage: 'native', tier: 'work' }, { slug: local, usage: 'local', tier: 'work' }] } }, () => snapshots);
  const seen: ResponsesBody[] = [];
  let quota = false;
  provider.state.reply = () => say('LOCAL');
  const app = await fixtureRouter({
    autoRouting: { router, authFailed: () => {} },
    upstreamFetch: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as ResponsesBody; seen.push(body);
      if (quota) { quota = false; return Response.json({ error: { type: 'usage_limit_reached' } }, { status: 429 }); }
      return streamResponse(responseObject(body, { ...EMPTY_OUTPUT, text: 'NATIVE' }));
    },
  });
  try {
    expect(await (await post(app, { model, input: 'plain' })).text()).toContain('LOCAL');
    expect(await (await post(app, { model, input: 'search', tools: [{ type: 'web_search' }] })).text()).toContain('NATIVE');
    expect(await (await post(app, { model, input: 'draw', tools: [{ type: 'image_generation' }], tool_choice: { type: 'image_generation' } })).text()).toContain('NATIVE');
    expect(seen.map(body => [body.model, body.tools?.map(tool => tool.type)])).toEqual([['gpt-6.1-sol', ['web_search']], ['gpt-6.1-sol', ['image_generation']]]);
    expect(provider.messages().length).toBe(1);
    // An offered hosted tool is a preference: with the native account spent, the local one serves the turn.
    snapshots.native.windows[0]!.used = 1;
    expect(await (await post(app, { model, input: 'search', tools: [{ type: 'web_search' }] })).text()).toContain('LOCAL');
    expect(provider.messages().length).toBe(2);
    // A required web search is met locally by Claude's own search tool; image generation is not.
    provider.state.reply = () => anthropicStream([{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } }, { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://example.org/a', title: 'A' }] }, { type: 'text', text: 'LOCAL' }]);
    const required = await (await post(app, { model, input: 'search', tools: [{ type: 'web_search' }], tool_choice: 'required' })).text();
    expect(required).toContain('LOCAL');
    expect(required).toContain('"web_search_call"');
    expect(required).toContain('https://example.org/a');
    expect(provider.messages().length).toBe(3);
    const explicit = await (await post(app, { model: local, input: 'search', tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } })).text();
    expect(explicit).toContain('https://example.org/a');
    expect(provider.messages().length).toBe(4);
    provider.state.reply = () => say('LOCAL');
    // A forced hosted tool is a requirement and is refused rather than silently dropped.
    const refused = await post(app, { model, input: 'draw', tools: [{ type: 'image_generation' }], tool_choice: { type: 'image_generation' } });
    expect(refused.ok).toBe(false);
    expect(await refused.text()).toContain('cannot run OpenAI-hosted tools (image_generation)');
    expect(provider.messages().length).toBe(4);
    // A native quota refusal must not send the local slug upstream: the turn fails retryably (server_error)
    // and Codex's retry, routed afresh, lands on the local account.
    snapshots.native.windows[0]!.used = 0.8;
    quota = true;
    const before = seen.length;
    const switched = await (await post(app, { model, input: 'search again', tools: [{ type: 'web_search' }] })).text();
    expect(switched).toContain('server_error');
    expect(switched).not.toContain('NATIVE');
    expect(seen.slice(before).map(body => body.model)).toEqual(['gpt-6.1-sol']);
    expect(await (await post(app, { model, input: 'search again', tools: [{ type: 'web_search' }] })).text()).toContain('LOCAL');
    expect(seen.length).toBe(before + 1);
    expect(provider.messages().length).toBe(5);
  } finally {
    await app.close();
    (BACKENDS as SubscriptionBackend[]).splice(BACKENDS.indexOf(row.backend), 1);
    provider.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an auto route whose accounts are all local still serves turns that merely offer hosted tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-hosted-local-'));
  const provider = anthropicFixture();
  const row = createClaudeAccountBackend({ ...provider.options(), configDir: join(dir, 'profile'), prefix: 'hostedlocal', label: 'Fixture', expectedEmail: 'work@example.com', expectedOrg: 'org_work', models: ['claude-opus-5-5'] });
  (BACKENDS as SubscriptionBackend[]).push(row.backend);
  const local = Object.keys(row.backend.models)[0]!;
  const model = 'auto-claude-opus-5-5';
  const at = Date.now() / 1000;
  const snapshots = { local: { updatedAt: at, windows: [{ name: 'weekly', used: 0.2, resetsAt: null, minutes: 10080 }] } };
  const router = new SmartRouter({ policy: DEFAULT_POLICY, routes: { [model]: [{ slug: local, usage: 'local', tier: 'work' }] } }, () => snapshots);
  provider.state.reply = () => say('LOCAL');
  const app = await fixtureRouter({ autoRouting: { router, authFailed: () => {} }, upstreamFetch: async () => { throw new Error('no native account here'); } });
  try {
    // Codex offers web_search and image_generation on ordinary turns (Dec 5 regression).
    expect(await (await post(app, { model, input: 'hi', tools: [{ type: 'web_search' }, { type: 'image_generation' }] })).text()).toContain('LOCAL');
    expect(provider.messages().length).toBe(1);
  } finally {
    await app.close();
    (BACKENDS as SubscriptionBackend[]).splice(BACKENDS.indexOf(row.backend), 1);
    provider.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ensureFresh blocks only when cold; stale snapshots serve immediately while refreshing in the background', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-swr-'));
  let calls = 0;
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  const source = { team: { kind: 'claude' as const, configDir: '/fixture', routerSnapshot: 'team.json' } };
  const readUsage = async () => {
    calls++;
    await gate;
    return { seven_day: { utilization: calls * 10, resets_at: new Date(Date.now() + 86400000).toISOString() } };
  };
  try {
    // Cold start with no saved snapshots: ensureFresh awaits initial poll.
    const cold = new UsagePoller(source, dir, 60_000, { readClaudeUsage: readUsage });
    await cold.ensureFresh();
    expect(calls).toBe(1);
    expect(cold.snapshots().team?.windows[0]?.used).toBe(0.1);

    // Write a stale cached snapshot (120s old) and start a new poller with a slow upstream poll.
    const staleAt = Math.floor(Date.now() / 1000) - 120;
    await writeFile(join(dir, 'usage-snapshots.json'), JSON.stringify({
      team: { updatedAt: staleAt, windows: [{ name: 'seven_day', used: 0.25, resetsAt: null, minutes: 10080 }] },
    }));
    gate = new Promise<void>(resolve => { release = resolve; });
    const warm = new UsagePoller(source, dir, 60_000, { readClaudeUsage: readUsage });
    const t0 = performance.now();
    await warm.ensureFresh();
    expect(performance.now() - t0).toBeLessThan(50);
    expect(calls).toBe(2);
    expect(warm.snapshots().team?.windows[0]?.used).toBe(0.25);

    // Background refresh completes and updates the cached snapshot without blocking a second caller.
    await warm.ensureFresh();
    expect(calls).toBe(2);
    release();
    for (let i = 0; i < 50 && warm.snapshots().team?.windows[0]?.used === 0.25; i++) await Bun.sleep(5);
    expect(warm.snapshots().team?.windows[0]?.used).toBe(0.2);

    // Per-response router snapshot file is reflected immediately when modified on disk.
    await writeFile(join(dir, 'team.json'), JSON.stringify({
      updated_at: Math.floor(Date.now() / 1000) + 5,
      seven_day: { used_percent: 42, resets_at: null, window_minutes: 10080 },
    }));
    expect(warm.snapshots().team?.windows.find(w => w.name === 'seven_day')?.used).toBe(0.42);
  } finally {
    release?.();
    await rm(dir, { recursive: true, force: true });
  }
});
