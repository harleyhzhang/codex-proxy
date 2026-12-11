// The native Cursor tool path against a scripted SDK that behaves like the real one: Codex tools
// arrive as SDK custom tools, the model's calls come back through their `execute` callbacks, and the
// run waits for the router's answer before it continues. The script is chosen by a word in the prompt.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmod, readdir, rm, writeFile } from 'node:fs/promises';
import type { JsonRecord } from '../src/json';
import { responseObject } from '../src/protocol/output';
import type { ProxyOutput, ResponseInputItem, ResponsesRequest, ToolCall } from '../src/protocol/types';
import { scriptedCursor } from './cursor-sdk-fixture';
import { NativeRun } from '../src/backends/cursor-native';
import { BackendError } from '../src/backends/contract';

const savedSettle = process.env.CURSOR_TOOL_SETTLE_MS;
beforeAll(() => { process.env.CURSOR_TOOL_SETTLE_MS = '60'; });
afterAll(() => { if (savedSettle === undefined) delete process.env.CURSOR_TOOL_SETTLE_MS; else process.env.CURSOR_TOOL_SETTLE_MS = savedSettle; });

type Fixture = Awaited<ReturnType<typeof scriptedCursor>>;
async function fixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const f = await scriptedCursor();
  try { await run(f); }
  finally { await f.backend.close(); await rm(f.root, { recursive: true, force: true }); }
}

const TOOLS: ResponsesRequest['tools'] = [
  { type: 'function', name: 'echo', description: 'Echo a value', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } },
  { type: 'custom', name: 'apply_patch', description: 'Apply a patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } },
];
const request = (text: string, tools = TOOLS): ResponsesRequest => ({ model: 'kimi-k3', input: [{ role: 'user', content: text }], instructions: 'Follow the user request.', tools, reasoning: { effort: 'high' } });
/** What Codex sends next: the history, this turn's output items and one result per call. */
function nextTurn(prior: ResponsesRequest, output: ProxyOutput, results: unknown[]): ResponsesRequest {
  if (!Array.isArray(prior.input)) throw new Error('expected input array');
  const items = responseObject(prior, output).output as ResponseInputItem[];
  const answers = output.toolCalls.map((call, index) => ({ type: items.find(item => item.call_id === call.callId)?.type === 'custom_tool_call' ? 'custom_tool_call_output' : 'function_call_output', call_id: call.callId, output: results[index] }));
  return { ...prior, input: [...prior.input, ...items, ...answers] as ResponseInputItem[] };
}
const find = (f: Fixture, operation: string) => f.events.filter(event => event.operation === operation);

test('Codex tools are the only tools: custom tools behind the MCP group alone, on an empty file tree with no settings', () => fixture(async f => {
  await f.backend.run(request('PLAIN'));
  await f.backend.run(request('PLAIN', []));
  const [create] = find(f, 'create');
  expect(create).toMatchObject({ tools: ['mcp'], disallowed: ['task'], settingSources: [], fs: { empty: true }, apiKey: 'fixture-key' });
  const [withTools, withoutTools] = find(f, 'send');
  expect(withTools?.tools).toEqual(['echo', 'apply_patch']);
  expect((withTools?.schemas as JsonRecord).echo).toEqual({ type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false });
  expect((withTools?.schemas as JsonRecord).apply_patch).toEqual({ type: 'object', properties: { input: { type: 'string', description: 'The complete raw input for this tool.' } }, required: ['input'], additionalProperties: false });
  expect(withTools?.model).toEqual({ id: 'kimi-k3', params: [{ id: 'reasoning', value: 'high' }] });
  expect(withoutTools?.tools).toEqual([]);
}));

test('a turn that forbids calls (compaction) gets no tools', () => fixture(async f => {
  await f.backend.run({ ...request('PLAIN'), tool_choice: 'none', parallel_tool_calls: false });
  expect(find(f, 'send')[0]?.tools).toEqual([]);
}));

test('a turn that forbids parallel calls still runs with tools and asks for one call at a time', () => fixture(async f => {
  await f.backend.run({ ...request('PLAIN'), parallel_tool_calls: false });
  expect(f.count('send')).toBe(1);
  expect(JSON.stringify(find(f, 'send')[0])).toContain('one tool call at a time');
}));

test.each([
  { tool_choice: 'required' },
  { tool_choice: { type: 'function', name: 'echo' } },
  { max_output_tokens: 10 },
])('unsupported explicit Cursor controls fail before SDK setup: %j', controls => fixture(async f => {
  await expect(f.backend.run({ ...request('PLAIN'), ...controls })).rejects.toThrow('Unsupported Cursor');
  expect(f.count('create')).toBe(0); expect(f.count('send')).toBe(0);
}));

test.each(['cancel', 'timeout'])('a stalled SDK send releases its turn on %s and owns the late run', mode => fixture(async f => {
  const previousSpare = process.env.CURSOR_SPARE_AGENTS, previousTimeout = process.env.CURSOR_TIMEOUT_MS;
  process.env.CURSOR_SPARE_AGENTS = '0'; process.env.CURSOR_TIMEOUT_MS = '30';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); f.state.sendWait = () => gate;
  const controller = new AbortController();
  const pending = f.backend.run(request('PLAIN'), controller.signal).catch((error: unknown) => error);
  try {
    for (let i = 0; i < 100 && !f.count('attempt'); i++) await Bun.sleep(2);
    expect(f.count('attempt')).toBe(1);
    if (mode === 'cancel') controller.abort(new Error('client stopped'));
    const error = await Promise.race([pending, Bun.sleep(500).then(() => 'still hanging')]);
    expect(error).toBeInstanceOf(Error);
    const attempts = mode === 'timeout' ? 2 : 1;
    expect(f.count('close')).toBe(attempts);
    release();
    for (let i = 0; i < 1000 && f.count('cancel') < attempts; i++) await Bun.sleep(2);
    expect(f.count('cancel')).toBe(attempts);
    f.state.sendWait = async () => {};
    expect((await f.backend.run(request('PLAIN'))).text).toBe('hello');
  } finally {
    controller.abort(); release(); await pending;
    if (previousSpare === undefined) delete process.env.CURSOR_SPARE_AGENTS; else process.env.CURSOR_SPARE_AGENTS = previousSpare;
    if (previousTimeout === undefined) delete process.env.CURSOR_TIMEOUT_MS; else process.env.CURSOR_TIMEOUT_MS = previousTimeout;
  }
}));

test('a stalled cancellation RPC cannot prevent local disposal or the next request', () => fixture(async f => {
  const previous = process.env.CURSOR_CLEANUP_TIMEOUT_MS; process.env.CURSOR_CLEANUP_TIMEOUT_MS = '20';
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  f.state.cancelWait = () => gate;
  const controller = new AbortController(); const pending = f.backend.run(request('HANG'), controller.signal).catch((error: unknown) => error);
  try {
    for (let i = 0; i < 100 && !f.count('send'); i++) await Bun.sleep(2);
    controller.abort(new Error('client stopped'));
    expect(await Promise.race([pending, Bun.sleep(500).then(() => 'still hanging')])).toBeInstanceOf(Error);
    expect(f.count('close')).toBeGreaterThanOrEqual(1);
    f.state.cancelWait = async () => {};
    expect((await f.backend.run(request('PLAIN'))).text).toBe('hello');
  } finally { release(); await pending; if (previous === undefined) delete process.env.CURSOR_CLEANUP_TIMEOUT_MS; else process.env.CURSOR_CLEANUP_TIMEOUT_MS = previous; }
}));

test('the shorter default batches nearby parallel calls and continues delayed calls on the same SDK run', () => fixture(async f => {
  const previous = process.env.CURSOR_TOOL_SETTLE_MS; delete process.env.CURSOR_TOOL_SETTLE_MS;
  try {
    const first = request('PARALLEL');
    const batched = await f.backend.run(first);
    expect(batched.toolCalls).toHaveLength(2);
    expect((await f.backend.run(nextTurn(first, batched, ['a', 'b']))).text).toBe('got:a|b');
    f.state.toolGapMs = 80;
    let current = request('PARALLEL'), calls = 0, turns = 0;
    let out: ProxyOutput;
    do {
      out = await f.backend.run(current); calls += out.toolCalls.length; turns++;
      // A real slow tool can finish after another call has arrived while this turn is detached.
      if (out.toolCalls.length) await Bun.sleep(100);
      current = nextTurn(current, out, out.toolCalls.map(() => 'ok'));
    } while (out.toolCalls.length && turns < 5);
    expect(out.text).toBe('got:ok|ok'); expect(calls).toBe(2); expect(turns).toBe(3);
    expect(f.count('send')).toBe(2); // one per independent conversation, never per continuation
  } finally { if (previous === undefined) delete process.env.CURSOR_TOOL_SETTLE_MS; else process.env.CURSOR_TOOL_SETTLE_MS = previous; }
}));

test('a tool call reaches Codex as a call and its result continues the same run, with no new agent or prompt', () => fixture(async f => {
  const first = request('ONE_TOOL');
  const calling = await f.backend.run(first);
  expect(calling.text).toBe('working');
  expect(calling.toolCalls).toHaveLength(1);
  expect(calling.toolCalls[0]).toMatchObject({ name: 'echo', arguments: '{"value":"v1"}' });
  const done = await f.backend.run(nextTurn(first, calling, ['fixture-result']));
  expect(done).toMatchObject({ text: 'got:fixture-result', toolCalls: [] });
  expect(find(f, 'send')).toHaveLength(1);
  expect(String(find(f, 'send')[0]?.text)).not.toContain('tool_calls');
}));

test('the agent for the next turn is ready before it starts', () => fixture(async f => {
  f.backend.prewarm?.(request('PLAIN'));
  for (let i = 0; i < 1000 && f.count('create') < 2; i++) await Bun.sleep(5);
  expect(f.count('create')).toBe(2);
  await f.backend.run(request('PLAIN'));
  // The turn used the ready agent and a new one was readied behind it.
  for (let i = 0; i < 1000 && f.count('create') < 3; i++) await Bun.sleep(5);
  expect(f.count('create')).toBe(3);
  // The two spares are created concurrently, so either may finish first; the turn must not have made its own.
  expect(['agent-1', 'agent-2']).toContain(String(find(f, 'send')[0]?.agentId));
}));

test('a held run that reaches Cursor\'s summary replays the Codex history in a fresh run instead of failing', () => fixture(async f => {
  const first = request('LATE_SUMMARY');
  const calling = await f.backend.run(first);
  expect(calling.toolCalls).toHaveLength(1);
  const done = await f.backend.run(nextTurn(first, calling, ['late-result']));
  expect(done).toMatchObject({ text: 'replayed', toolCalls: [] });
  expect(find(f, 'send')).toHaveLength(2);
}));

test('several tool steps in one run each become one Codex turn', () => fixture(async f => {
  const first = request('TWO_STEPS');
  const one = await f.backend.run(first);
  const second = nextTurn(first, one, ['r1']);
  const two = await f.backend.run(second);
  expect(two).toMatchObject({ text: 'again', toolCalls: [{ name: 'echo', arguments: '{"value":"v2"}' }] });
  const done = await f.backend.run(nextTurn(second, two, ['r2']));
  expect(done.text).toBe('got:r1,r2');
  expect(find(f, 'send')).toHaveLength(1);
}));

test('parallel calls made close together are delivered together and answered together', () => fixture(async f => {
  const first = request('PARALLEL');
  const calling = await f.backend.run(first);
  expect(calling.toolCalls.map(call => call.arguments)).toEqual(['{"value":"a"}', '{"value":"b"}']);
  const done = await f.backend.run(nextTurn(first, calling, ['ra', 'rb']));
  expect(done.text).toBe('got:ra|rb');
}));

test('raw-input tools pass their input string through, and a malformed raw input is refused to the model, not Codex', () => fixture(async f => {
  const first = request('PATCH');
  const calling = await f.backend.run(first);
  expect(calling.toolCalls[0]).toMatchObject({ name: 'apply_patch', arguments: '*** Begin Patch' });
  expect((await f.backend.run(nextTurn(first, calling, ['Success']))).text).toBe('patched:Success');
  expect(await f.backend.run(request('BAD_RAW'))).toMatchObject({ text: 'refused:true', toolCalls: [] });
}));

test('an image in a tool result reaches the model as an image', () => fixture(async f => {
  const first = request('ONE_TOOL');
  const calling = await f.backend.run(first);
  const done = await f.backend.run(nextTurn(first, calling, [[{ type: 'input_text', text: 'shot' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }]]));
  expect(done.text).toBe('got:shot|image:image/png');
}));

test('a changed history replays a fresh agent, and the abandoned run is cancelled with its call released', () => fixture(async f => {
  const first = request('ONE_TOOL');
  const calling = await f.backend.run(first);
  const changed = nextTurn(first, calling, ['fixture-result']);
  (changed.input as ResponseInputItem[]).push({ role: 'user', content: 'PLAIN and also this' });
  expect((await f.backend.run(changed)).text).toBe('hello');
  await Bun.sleep(50);
  expect(find(f, 'send')).toHaveLength(2);
  expect(f.count('cancel')).toBe(1);
  expect((find(f, 'tool-result')[0]?.result as JsonRecord).isError).toBe(true);
}));

test('a held run that Codex never continues expires, releasing its call and cancelling the run', () => fixture(async f => {
  const savedIdle = process.env.CURSOR_SESSION_IDLE_MS;
  process.env.CURSOR_SESSION_IDLE_MS = '150';
  try {
    const first = request('ONE_TOOL');
    const calling = await f.backend.run(first);
    await Bun.sleep(400);
    expect(f.count('cancel')).toBe(1);
    expect((find(f, 'tool-result')[0]?.result as JsonRecord).isError).toBe(true);
    // A late result is replayed in a fresh agent rather than lost.
    await f.backend.run(nextTurn(first, calling, ['late']));
    expect(find(f, 'send')).toHaveLength(2);
  } finally { if (savedIdle === undefined) delete process.env.CURSOR_SESSION_IDLE_MS; else process.env.CURSOR_SESSION_IDLE_MS = savedIdle; }
}));

test('past the cap of runs waiting on Codex, the oldest is ended and replays if continued later', () => fixture(async f => {
  const saved = process.env.CURSOR_MAX_HELD_RUNS;
  process.env.CURSOR_MAX_HELD_RUNS = '1';
  try {
    const first = request('ONE_TOOL');
    const calling = await f.backend.run(first);
    expect((await f.backend.run(request('PLAIN other chat'))).text).toBe('hello');
    await f.backend.run(nextTurn(first, calling, ['late']));
    expect(find(f, 'send')).toHaveLength(3);
    expect(f.count('cancel')).toBe(1);
  } finally { if (saved === undefined) delete process.env.CURSOR_MAX_HELD_RUNS; else process.env.CURSOR_MAX_HELD_RUNS = saved; }
}));

test('any tool other than Codex\'s stops the turn as a native action', () => fixture(async f => {
  await expect(f.backend.run(request('NATIVE_SHELL'))).rejects.toThrow(/native action/);
}));

test('Cursor summarizing its own context is a context overflow, so Codex compacts', () => fixture(async f => {
  expect(await f.backend.run(request('SUMMARY')).catch((error: { code?: string }) => error.code)).toBe('context_length_exceeded');
}));

test('cancelling a turn while the model works cancels the run and cleans up its agent', () => fixture(async f => {
  const controller = new AbortController();
  const pending = f.backend.run(request('HANG'), controller.signal);
  for (let i = 0; i < 1000 && f.count('send') < 1; i++) await Bun.sleep(5);
  controller.abort();
  await expect(pending).rejects.toThrow();
  await Bun.sleep(20);
  expect(f.count('cancel')).toBe(1);
  expect(find(f, 'close').map(event => event.agentId)).toContain('agent-1');
}));

test('function arguments that miss a required field go back to the model and never reach Codex', () => fixture(async f => {
  const output = await f.backend.run(request('BAD_ARGS'));
  expect(output.toolCalls).toEqual([]);
  expect(output.text).toBe('refused:true:echo needs value; its parameters are value. The tool did not run.');
}));

test('the prompt lists each tool schema and names the raw-input tools, so no discovery step is needed', () => fixture(async f => {
  await f.backend.run(request('PLAIN'));
  const prompt = String(find(f, 'send')[0]?.text);
  expect(prompt).toContain('- echo: {"type":"object","properties":{"value":{"type":"string"}}');
  expect(prompt).toContain('Only apply_patch takes one raw string');
}));

test('recognized image parts travel as SDK attachments while ordinary tool metadata stays in text', () => fixture(async f => {
  const inline = 'data:image/png;base64,AAAA';
  await f.backend.run({ ...request('PLAIN'), tools: [], input: [
    { role: 'user', content: [{ type: 'input_text', text: 'PLAIN describe' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }] },
    { type: 'computer_call_output', call_id: 'typed', output: { type: 'computer_screenshot', image_url: inline } },
    { type: 'computer_call_output', call_id: 'legacy', output: { image_url: inline } },
    { type: 'function_call_output', call_id: 'metadata', output: { image_url: 'https://example.invalid/metadata.png', file_id: 'database-row' } },
  ] as ResponseInputItem[] });
  const [send] = find(f, 'send');
  expect(send?.images).toBe(3);
  expect(String(send?.text)).toContain('https://example.invalid/metadata.png');
  expect(f.backend.catalog.find(model => model.slug === 'fixture-grok-4.7')?.inputModalities).toEqual(['text', 'image']);
  expect(f.backend.catalog.find(model => model.slug === 'fixture-kimi-k3')?.inputModalities).toEqual(['text', 'image']);
}));

test('a held run never continues under a rotated, exposed or foreign credential', () => fixture(async f => {
  const first = request('ONE_TOOL');
  const calling = await f.backend.run(first);
  await writeFile(f.auth, JSON.stringify({ apiKey: 'rotated-key', email: 'test@example.com', backendUrl: 'https://api2.cursor.sh' }));
  await f.backend.run(nextTurn(first, calling, ['r']));
  expect(find(f, 'send')).toHaveLength(2);
  expect(f.count('cancel')).toBe(1);

  const again = await f.backend.run(first);
  await chmod(f.auth, 0o644);
  await expect(f.backend.run(nextTurn(first, again, ['r']))).rejects.toThrow('owner-only');
  await chmod(f.auth, 0o600);
  const third = await f.backend.run(first);
  await writeFile(f.auth, JSON.stringify({ apiKey: 'foreign-key', email: 'test@example.com', backendUrl: 'https://api2.cursor.sh' }));
  f.state.me = () => ({ userEmail: 'other@example.com', userId: 'fixture' });
  await expect(f.backend.run(nextTurn(first, third, ['r']))).rejects.toThrow('differs from the pinned identity');
}));

test('each Codex turn streams the run written for it: thinking, text, and calls as soon as the model makes them', () => fixture(async f => {
  const first = request('TWO_STEPS THINK');
  const seen: string[][] = [[], [], []];
  const sink = (i: number) => ({
    text: (delta: string) => { seen[i]!.push(delta); },
    reasoning: (delta: string) => { seen[i]!.push(`thinking:${delta}`); },
    call: (call: ToolCall) => { seen[i]!.push(`call:${call.arguments}`); },
    get started() { return seen[i]!.length > 0; },
  });
  const one = await f.backend.run(first, undefined, sink(0));
  const second = nextTurn(first, one, ['r1']);
  const two = await f.backend.run(second, undefined, sink(1));
  const done = await f.backend.run(nextTurn(second, two, ['r2']), undefined, sink(2));
  expect(seen).toEqual([['thinking:pondering', 'working', 'call:{"value":"v1"}'], ['again', 'call:{"value":"v2"}'], ['got:r1,r2']]);
  expect([one.toolCalls.length, two.toolCalls.length, done.text]).toEqual([1, 1, 'got:r1,r2']);
}));

test('every finished or abandoned agent leaves no working directory behind', () => fixture(async f => {
  const first = request('ONE_TOOL');
  await f.backend.run(first);
  await f.backend.run(request('PLAIN'));
  await f.backend.close();
  expect((await readdir(f.root)).filter(name => name.startsWith('agent-'))).toEqual([]);
}));

const leakedCall = '<|open|>toolscall tool="CallDynamicTool" index="1"<|sep|><|open|>argument key="namespace" type="string"<|sep|>custom-user-tools';

test('tool protocol never streams, at every split boundary and one character per delta', async () => {
  const chunks = Array.from({ length: '<|open|>toolscall'.length + 1 }, (_, i) => [leakedCall.slice(0, i), leakedCall.slice(i)]);
  chunks.push([...leakedCall]);
  for (const parts of chunks) {
    const seen: string[] = [];
    const run = new NativeRun(new Map(), 0);
    run.attach({ text: text => { seen.push(text); }, get started() { return seen.length > 0; } });
    for (const part of parts) run.appendText(part);
    run.finish();
    const error: unknown = await run.next(new AbortController().signal).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).retryable).toBe(true);
    expect(seen.join('')).toBe('');
    expect(run.text).toBe('');
  }
});

test('ordinary text and incomplete marker prefixes are preserved and still stream', async () => {
  const run = new NativeRun(new Map(), 0);
  const seen: string[] = [];
  run.attach({ text: text => { seen.push(text); }, get started() { return seen.length > 0; } });
  run.appendText('hello <');
  expect(seen).toEqual(['hello ']);
  run.appendText('tag> and <|op');
  run.finish();
  expect((await run.next(new AbortController().signal)).text).toBe('hello <tag> and <|op');
  expect(seen.join('')).toBe('hello <tag> and <|op');
});

test('a raw tool serialization gets one fresh attempt before any text or call reaches Codex', () => fixture(async f => {
  let attempts = 0;
  const original = f.state.result;
  f.state.result = (text, model, final) => original(text, model, ++attempts === 1 ? leakedCall : final);
  f.state.textChunks = text => [...text];
  const seen: string[] = [];
  const output = await f.backend.run(request('PLAIN'), undefined, { text: text => { seen.push(text); }, get started() { return seen.length > 0; } });
  expect(output.text).toBe('hello');
  expect(seen.join('')).toBe('hello');
  expect(f.count('send')).toBe(2);
  expect(find(f, 'tool-result')).toHaveLength(0);
  // Normal native calls and their same-run continuation still work after the failed run is closed.
  const first = request('ONE_TOOL');
  const calling = await f.backend.run(first);
  expect((await f.backend.run(nextTurn(first, calling, ['ok']))).text).toBe('got:ok');
}));

test('persistent tool serialization stops after two attempts and executes no markup', () => fixture(async f => {
  f.state.result = (_text, model) => ({ status: 'finished', model, result: leakedCall });
  await expect(f.backend.run(request('PLAIN'))).rejects.toThrow('tool-call markup');
  expect(f.count('send')).toBe(2);
  expect(find(f, 'tool-result')).toHaveLength(0);
}));

test('serialization after already streamed prose is blocked without replaying the turn', () => fixture(async f => {
  f.state.result = (_text, model) => ({ status: 'finished', model, result: 'Working.\n' + leakedCall });
  f.state.textChunks = text => [...text];
  const seen: string[] = [];
  await expect(f.backend.run(request('PLAIN'), undefined, { text: text => { seen.push(text); }, get started() { return seen.length > 0; } })).rejects.toThrow('tool-call markup');
  expect(seen.join('')).toBe('Working.\n');
  expect(f.count('send')).toBe(1);
}));

test('serialization after a real tool call never replays that action, including without a stream sink', () => fixture(async f => {
  f.state.result = (_text, model) => ({ status: 'finished', model, result: leakedCall });
  const first = request('ONE_TOOL');
  const calling = await f.backend.run(first);
  await expect(f.backend.run(nextTurn(first, calling, ['ok']))).rejects.toThrow('tool-call markup');
  expect(f.count('send')).toBe(1);
  expect(find(f, 'tool-result')).toHaveLength(1);
}));

test('a router that exits (restart, SIGTERM) leaves no agent folder behind', () => fixture(async f => {
  const script = `
    import { createCursorBackend } from ${JSON.stringify(import.meta.dir + '/../src/backends/cursor.ts')};
    import { scriptedSdk } from ${JSON.stringify(import.meta.dir + '/cursor-sdk-fixture.ts')};
    const scripted = scriptedSdk();
    const backend = createCursorBackend({ authFile: ${JSON.stringify(f.auth)}, cwd: ${JSON.stringify(f.root)}, expectedEmail: 'test@example.com', expectedUserId: 'fixture', prefix: 'exitfixture', label: 'Fixture', sdk: async () => scripted.sdk });
    await backend.run({ model: 'kimi-k3', input: [{ role: 'user', content: 'PLAIN' }], reasoning: { effort: 'high' } });
    for (let i = 0; i < 100 && scripted.events.filter(e => e.operation === 'create').length < 3; i++) await Bun.sleep(5);
    process.once('SIGTERM', () => process.exit(143));
    console.log('ready');
    await new Promise(() => {});
  `;
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'ignore' });
  const reader = child.stdout.getReader();
  let out = '';
  while (!out.includes('ready')) { const { value, done } = await reader.read(); if (done) break; out += new TextDecoder().decode(value); }
  expect((await readdir(f.root)).filter(name => name.startsWith('agent-'))).toHaveLength(2);
  child.kill('SIGTERM');
  expect(await child.exited).toBe(143);
  expect((await readdir(f.root)).filter(name => name.startsWith('agent-'))).toEqual([]);
}));

test('prewarm fills a multi-spare pool so two parallel turns run without waiting on Agent.create', () => fixture(async f => {
  const previousSpare = process.env.CURSOR_SPARE_AGENTS;
  delete process.env.CURSOR_SPARE_AGENTS;
  try {
    f.backend.prewarm?.(request('PLAIN'));
    for (let i = 0; i < 1000 && f.count('create') < 2; i++) await Bun.sleep(5);
    expect(f.count('create')).toBe(2);
    const [a, b] = await Promise.all([f.backend.run(request('PLAIN')), f.backend.run(request('PLAIN'))]);
    expect(a.text).toBe('hello');
    expect(b.text).toBe('hello');
    for (let i = 0; i < 1000 && f.count('create') < 4; i++) await Bun.sleep(5);
    expect(f.count('create')).toBe(4);
  } finally {
    if (previousSpare === undefined) delete process.env.CURSOR_SPARE_AGENTS; else process.env.CURSOR_SPARE_AGENTS = previousSpare;
  }
}));
