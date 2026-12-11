import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { CompactionBridge, dropArgumentEncryption, restoreAgentMessages } from '../src/router/bridge';
import { SummaryCodec } from '../src/router/capsule';
import { UpstreamStatusError } from '../src/router/upstream';
import { sha256 } from '../src/json';
import type { StreamEvent } from '../src/protocol/types';

const codec = new SummaryCodec(Buffer.alloc(32, 9));
const sse = (events: StreamEvent[]) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
const success = () => sse([{ type: 'response.output_text.delta', delta: 'complete summary' }, { type: 'response.completed', response: { status: 'completed' } }]);
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

test.each(['response.failed', 'response.incomplete', 'error', 'done-only'])('partial restoration ending in %s is never cached; a successful retry repairs it', async type => {
  const dir = await mkdtemp('/tmp/bridge-terminal-'); let calls = 0;
  const bridge = new CompactionBridge(codec, dir, async () => {
    calls++;
    if (calls > 1) return success();
    const prefix = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
    return type === 'done-only' ? new Response(prefix + 'data: [DONE]\n\n') : sse([
      { type: 'response.output_text.delta', delta: 'partial' },
      { type, response: { status: type.split('.')[1], error: { code: 'server_error' } } },
    ]);
  }, ['fixture']);
  try {
    await expect(bridge.summary('gAAAA-fixture')).rejects.toBeInstanceOf(UpstreamStatusError);
    expect(await readdir(dir)).toEqual([]);
    expect(await bridge.summary('gAAAA-fixture')).toBe('complete summary');
    expect(await bridge.summary('gAAAA-fixture')).toBe('complete summary');
    expect(calls).toBe(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.each([['usage_limit_reached', 429], ['context_length_exceeded', 400], ['server_error', 502]] as const)('bridge preserves %s classification after partial text', async (code, status) => {
  const dir = await mkdtemp('/tmp/bridge-error-');
  const bridge = new CompactionBridge(codec, dir, async () => sse([
    { type: 'response.output_text.delta', delta: 'partial' },
    { type: 'response.failed', response: { error: { code, resets_at: 42 } } },
  ]), ['fixture']);
  try {
    const error: unknown = await bridge.summary('gAAAA-fixture').catch(error => error);
    expect(error).toBeInstanceOf(UpstreamStatusError);
    expect(error).toMatchObject({ status, fields: { code, resets_at: 42 } });
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('unchecked legacy bridge cache files are restored once under the completion policy', async () => {
  const dir = await mkdtemp('/tmp/bridge-legacy-'); let calls = 0;
  await Bun.write(`${dir}/${sha256('gAAAA-fixture')}.cap`, codec.seal('unchecked old partial'));
  const bridge = new CompactionBridge(codec, dir, async () => { calls++; return success(); });
  try { expect(await bridge.summary('gAAAA-fixture')).toBe('complete summary'); expect(await bridge.summary('gAAAA-fixture')).toBe('complete summary'); expect(calls).toBe(1); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('a cancelled waiter exits promptly without cancelling a shared restoration', async () => {
  const dir = await mkdtemp('/tmp/bridge-waiter-'); const ready = deferred<void>(), release = deferred<void>(); let upstreamSignal: AbortSignal | undefined;
  const bridge = new CompactionBridge(codec, dir, async (_body, signal) => { upstreamSignal = signal; ready.resolve(); await release.promise; return success(); });
  const controller = new AbortController(); const first = bridge.summary('gAAAA-fixture', controller.signal).catch(error => error);
  try {
    await ready.promise; const second = bridge.summary('gAAAA-fixture');
    controller.abort(new Error('cancel first')); expect(await first).toEqual(new Error('cancel first'));
    expect(upstreamSignal?.aborted).toBe(false);
    release.resolve(); expect(await second).toBe('complete summary');
  } finally { release.resolve(); await first; await rm(dir, { recursive: true, force: true }); }
});

test('the last cancelled waiter aborts upstream work; a fresh flight survives late old completion', async () => {
  const dir = await mkdtemp('/tmp/bridge-last-'); const ready = deferred<void>(), release = deferred<void>(); let oldSignal: AbortSignal | undefined, calls = 0;
  const bridge = new CompactionBridge(codec, dir, async (_body, signal) => {
    if (++calls === 1) { oldSignal = signal; ready.resolve(); await release.promise; }
    return success();
  });
  const controller = new AbortController(); const first = bridge.summary('gAAAA-fixture', controller.signal).catch(error => error);
  try {
    await ready.promise; controller.abort(); await first;
    expect(oldSignal?.aborted).toBe(true);
    expect(await bridge.summary('gAAAA-fixture')).toBe('complete summary');
    release.resolve(); await Bun.sleep(5);
    expect(await bridge.summary('gAAAA-fixture')).toBe('complete summary'); expect(calls).toBe(2);
  } finally { release.resolve(); await first; await rm(dir, { recursive: true, force: true }); }
});

test('a helper message written by another GPT account is read through that account after the caller gets 400', async () => {
  const dir = await mkdtemp('/tmp/bridge-account-'); const seen: string[] = [];
  const agentSuccess = () => sse([{ type: 'response.output_text.delta', delta: '{"message":"review PR 1"}' }, { type: 'response.completed', response: { status: 'completed' } }]);
  const bridge = new CompactionBridge(codec, dir, async body => {
    seen.push(String(body.model));
    if (body.model === 'work-gpt-b') return agentSuccess();
    if (body.model === 'work-gpt-a') throw new Error('catalog row missing');
    return new Response('{"error":{"code":"invalid_encrypted_content"}}', { status: 400 });
  }, ['gpt-a', 'work-gpt-a', 'work-gpt-b']);
  try {
    expect(await bridge.agentText({ type: 'agent_message', content: [] }, 'gAAAA-work')).toBe('review PR 1');
    expect(seen).toEqual(['gpt-a', 'work-gpt-a', 'work-gpt-b']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a caller quota error is reported when no other account can read the ciphertext', async () => {
  const dir = await mkdtemp('/tmp/bridge-quota-');
  const bridge = new CompactionBridge(codec, dir, async body => new Response(body.model === 'gpt-a' ? '{"error":{"code":"usage_limit_reached"}}' : '{}', { status: body.model === 'gpt-a' ? 429 : 400 }), ['gpt-a', 'work-gpt-a']);
  try { await expect(bridge.summary('gAAAA-quota')).rejects.toBeInstanceOf(UpstreamStatusError); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

const flagged = () => sse([
  { type: 'response.output_text.delta', delta: '{"message":"partial"}' },
  { type: 'response.failed', response: { status: 'failed', error: { type: 'invalid_request_error', code: 'invalid_prompt', message: 'Invalid prompt: your prompt was flagged' } } },
]);

test('a helper message OpenAI refuses to restate becomes a notice, and the refusal is not retried', async () => {
  const dir = await mkdtemp('/tmp/bridge-refused-'); const seen: string[] = [];
  const bridge = new CompactionBridge(codec, dir, async body => { seen.push(String(body.model)); return flagged(); }, ['gpt-a', 'work-gpt-a']);
  const item = { type: 'agent_message', author: '/root/diff_review', recipient: '/root', content: [{ type: 'input_text', text: 'Payload:\n' }, { type: 'encrypted_content', encrypted_content: 'gAAAA-flagged' }] };
  try {
    for (let turn = 0; turn < 2; turn++) {
      const [restored] = await restoreAgentMessages([item], bridge);
      expect(restored?.content).toEqual([
        { type: 'input_text', text: 'Payload:\n' },
        { type: 'input_text', text: expect.stringContaining('ask /root/diff_review to send it again') },
      ]);
    }
    expect(seen).toEqual(['gpt-a', 'work-gpt-a']);
    expect(await readdir(dir)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a refusal returned as a plain HTTP 400 is handled the same way', async () => {
  const dir = await mkdtemp('/tmp/bridge-refused-400-'); let calls = 0;
  const bridge = new CompactionBridge(codec, dir, async () => { calls++; return new Response('{"error":{"type":"invalid_request_error","code":"invalid_prompt","message":"Invalid prompt: your prompt was flagged as potentially violating our usage policy."}}', { status: 400 }); }, ['gpt-a', 'work-gpt-a']);
  const item = { type: 'agent_message', author: '/root/a/b', recipient: '/root', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-400' }] };
  try {
    for (let turn = 0; turn < 2; turn++) expect((await restoreAgentMessages([item], bridge))[0]?.content?.[0]).toMatchObject({ text: expect.stringContaining('declined to restate') });
    expect(calls).toBe(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a refused compaction summary still fails the turn', async () => {
  const dir = await mkdtemp('/tmp/bridge-refused-summary-');
  const bridge = new CompactionBridge(codec, dir, async () => flagged(), ['gpt-a']);
  try {
    await expect(bridge.summary('gAAAA-flagged')).rejects.toMatchObject({ fields: { code: 'invalid_prompt' } });
    expect(await readdir(dir)).toEqual([]);
  }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('a failed restoration stream moves on to the next account', async () => {
  const dir = await mkdtemp('/tmp/bridge-stream-next-'); const seen: string[] = [];
  const bridge = new CompactionBridge(codec, dir, async body => {
    seen.push(String(body.model));
    return body.model === 'gpt-a' ? sse([{ type: 'response.failed', response: { error: { code: 'server_error' } } }]) : success();
  }, ['gpt-a', 'work-gpt-a']);
  try { expect(await bridge.summary('gAAAA-next')).toBe('complete summary'); expect(seen).toEqual(['gpt-a', 'work-gpt-a']); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('transient helper restoration failures still fail the turn', async () => {
  const dir = await mkdtemp('/tmp/bridge-transient-');
  const bridge = new CompactionBridge(codec, dir, async () => new Response('{"error":{"code":"usage_limit_reached"}}', { status: 429 }), ['gpt-a']);
  const item = { type: 'agent_message', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-quota' }] };
  try { await expect(restoreAgentMessages([item], bridge)).rejects.toBeInstanceOf(UpstreamStatusError); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('GPT requests ask for inter-agent messages as plain text', () => {
  const message = { type: 'string', description: 'Message text.', encrypted: true };
  const plain = { type: 'string', description: 'Message text.' };
  const send = (schema: object) => ({ type: 'function', name: 'send_message', parameters: { type: 'object', properties: { target: { type: 'string' }, message: schema } } });
  const body = {
    model: 'gpt-a',
    tools: [send(message), { type: 'namespace', name: 'collaboration', tools: [send(message)] }, { type: 'web_search' }],
    input: [
      { type: 'tool_search_output', tools: [send(message)] },
      { type: 'message', role: 'user', content: 'hi' },
    ],
  };
  const stripped = dropArgumentEncryption(body);
  expect(stripped.tools).toEqual([send(plain), { type: 'namespace', name: 'collaboration', tools: [send(plain)] }, { type: 'web_search' }]);
  expect(stripped.input).toEqual([{ type: 'tool_search_output', tools: [send(plain)] }, { type: 'message', role: 'user', content: 'hi' }]);
  expect(body.tools[0]).toEqual(send(message));
  const data = { type: 'function', name: 'save', parameters: { type: 'object', properties: { opts: { type: 'object', default: { encrypted: true }, properties: { encrypted: { type: 'boolean', const: true } } } } } };
  expect(dropArgumentEncryption({ model: 'gpt-a', tools: [data] }).tools?.[0]).toBe(data);
  const secret = { type: 'function', name: 'store_credentials', parameters: { type: 'object', properties: { secret: { type: 'string', encrypted: true } } } };
  expect(dropArgumentEncryption({ model: 'gpt-a', tools: [secret, { type: 'namespace', name: 'vault', tools: [secret] }] }).tools).toEqual([secret, { type: 'namespace', name: 'vault', tools: [secret] }]);
  const foreign = { type: 'namespace', name: 'external_messaging', tools: [send(message)] };
  expect(dropArgumentEncryption({ model: 'gpt-a', tools: [foreign] }).tools?.[0]).toBe(foreign);
  const clean = { model: 'gpt-a', tools: [send(plain)], input: [{ type: 'message', role: 'user', content: 'hi' }] };
  expect(dropArgumentEncryption(clean)).toBe(clean);
});

test('a refused task going down to a helper still fails closed', async () => {
  const dir = await mkdtemp('/tmp/bridge-refused-task-');
  const bridge = new CompactionBridge(codec, dir, async () => flagged(), ['gpt-a']);
  const task = { type: 'agent_message', author: '/root', recipient: '/root/helper', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-task' }] };
  try { await expect(restoreAgentMessages([task], bridge)).rejects.toMatchObject({ fields: { code: 'invalid_prompt' } }); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('a non-policy invalid_prompt is not treated as a content refusal', async () => {
  const dir = await mkdtemp('/tmp/bridge-invalid-');
  const bridge = new CompactionBridge(codec, dir, async () => sse([{ type: 'response.failed', response: { error: { code: 'invalid_prompt', message: 'Invalid prompt: malformed item' } } }]), ['gpt-a']);
  const item = { type: 'agent_message', author: '/root/a', recipient: '/root', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-malformed' }] };
  try { await expect(restoreAgentMessages([item], bridge)).rejects.toBeInstanceOf(UpstreamStatusError); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('a streamed quota error from the caller is not replaced by a later account failing to connect', async () => {
  const dir = await mkdtemp('/tmp/bridge-quota-stream-');
  const bridge = new CompactionBridge(codec, dir, async body => {
    if (body.model === 'gpt-a') return sse([{ type: 'response.failed', response: { error: { code: 'usage_limit_reached', resets_at: 42 } } }]);
    throw new Error('catalog row missing');
  }, ['gpt-a', 'work-gpt-a']);
  try { await expect(bridge.summary('gAAAA-quota-stream')).rejects.toMatchObject({ status: 429, fields: { code: 'usage_limit_reached', resets_at: 42 } }); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('the caller account quota error outranks a later account refusal and nothing is remembered', async () => {
  const dir = await mkdtemp('/tmp/bridge-quota-refusal-'); const refusals = new Map(); let calls = 0;
  const bridge = new CompactionBridge(codec, dir, async body => { calls++; return body.model === 'gpt-a' ? new Response('{"error":{"code":"usage_limit_reached"}}', { status: 429 }) : flagged(); }, ['gpt-a', 'work-gpt-a'], { scope: '', jobs: new Map(), refusals });
  const item = { type: 'agent_message', author: '/root/a', recipient: '/root', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-quota-refusal' }] };
  try {
    await expect(restoreAgentMessages([item], bridge)).rejects.toMatchObject({ status: 429 });
    expect(refusals.size).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a stream that drops mid-read moves on to the next account and keeps the caller error class', async () => {
  const dir = await mkdtemp('/tmp/bridge-drop-'); const seen: string[] = [];
  const dropped = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"x"}\n\n')); controller.error(new Error('reset')); } }));
  const bridge = new CompactionBridge(codec, dir, async body => {
    seen.push(String(body.model));
    if (body.model === 'gpt-a') return new Response('{"error":{"code":"usage_limit_reached"}}', { status: 429 });
    return body.model === 'work-gpt-a' ? dropped() : success();
  }, ['gpt-a', 'work-gpt-a', 'work-gpt-b']);
  try {
    expect(await bridge.summary('gAAAA-drop')).toBe('complete summary');
    expect(seen).toEqual(['gpt-a', 'work-gpt-a', 'work-gpt-b']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const unterminated = () => new Response('data: {"type":"response.output_text.delta","delta":"x"}\n\n');

test('a lone dropped restoration stream stays a retryable transport failure', async () => {
  const dir = await mkdtemp('/tmp/bridge-lone-drop-');
  const bridge = new CompactionBridge(codec, dir, async () => unterminated(), ['gpt-a']);
  try { await expect(bridge.summary('gAAAA-lone')).rejects.toMatchObject({ name: 'ProxyTransportError' }); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('a dropped caller stream outranks a later refusal, and nothing is remembered', async () => {
  const dir = await mkdtemp('/tmp/bridge-drop-refusal-'); const refusals = new Map();
  const bridge = new CompactionBridge(codec, dir, async body => body.model === 'gpt-a' ? unterminated() : flagged(), ['gpt-a', 'work-gpt-a'], { scope: '', jobs: new Map(), refusals });
  const item = { type: 'agent_message', author: '/root/a', recipient: '/root', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-drop-refusal' }] };
  try {
    await expect(restoreAgentMessages([item], bridge)).rejects.toMatchObject({ name: 'ProxyTransportError' });
    expect(refusals.size).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a caller connection outage outranks a later refusal, and nothing is remembered', async () => {
  const dir = await mkdtemp('/tmp/bridge-outage-refusal-'); const refusals = new Map();
  const bridge = new CompactionBridge(codec, dir, async body => { if (body.model === 'gpt-a') throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); return flagged(); }, ['gpt-a', 'work-gpt-a'], { scope: '', jobs: new Map(), refusals });
  const item = { type: 'agent_message', author: '/root/a', recipient: '/root', content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA-outage-refusal' }] };
  try {
    await expect(restoreAgentMessages([item], bridge)).rejects.toMatchObject({ name: 'ProxyTransportError' });
    expect(refusals.size).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
