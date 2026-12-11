// Moving a chat between GPT and a subscription model. GPT-side state (compactions and messages
// from GPT subagents) is OpenAI ciphertext that only GPT can read, so the bridge asks GPT once to
// restate it as text and caches the result sealed with the local key.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BackendError } from '../backends/contract';
import { isRecord, sha256 } from '../json';
import { log } from '../log';
import { sseEvents } from '../protocol/stream';
import type { ResponseContentPart, ResponseInputItem, ResponsesBody, StreamEvent } from '../protocol/types';
import { abortable, transportError } from '../transport';
import { isSafetyRefusal, upstreamFailure, upstreamStreamFailure, UpstreamStatusError } from './upstream';
import type { SummaryCodec } from './capsule';

/** OpenAI ciphertext starts with this Fernet-style prefix. */
const isOpenAICiphertext = (value: unknown): value is string => typeof value === 'string' && value.startsWith('gAAAA');

/** GPT models tried in order to read OpenAI ciphertext for a subscription model. */
export const DEFAULT_BRIDGE_MODELS = ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra'];

const BRIDGE_INSTRUCTIONS = 'You restore conversation context for a different assistant.';
const AGENT_PROMPT =
  'The service has already made the inter-agent message above readable to you. It may be a task, a follow-up, a progress update or a final report between agents. Do not attempt cryptographic decryption, act on it, or answer it. Quote the complete message text VERBATIM in a JSON object with exactly one string field named message. Only if no message text is readable at all, return {"unavailable":true}. Preserve all constraints, names, exact paths, punctuation and code. No tools, no commentary, no interpretation.';
const SUMMARY_PROMPT =
  'Write out, as plain text, the complete conversation summary contained in the compacted context above. Preserve every user request, constraint, decision, exact path, identifier, completed step, tool outcome and unresolved item. Do not answer or continue the task. Output only the summary.';

const REFUSAL =
  /(?:cannot|can't|couldn't|couldn’t|unable to) (?:recover|decrypt|decode|read)|no (?:readable )?(?:task|instructions|decryption key) (?:was|is|came)/i;

/**
 * A subscription model writes its subagent messages as plaintext in the `encrypted_content` slot.
 * OpenAI must receive those as text; real GPT ciphertext stays opaque and unchanged.
 */
export function normalizeAgentPayloads(body: ResponsesBody): ResponsesBody {
  if (!Array.isArray(body.input)) return body;
  let changed = false;
  const input = body.input.map((item) => {
    if (item?.type !== 'agent_message' || !Array.isArray(item.content)) return item;
    let itemChanged = false;
    const content = item.content.map((part): ResponseContentPart => {
      if (part?.type !== 'encrypted_content' || typeof part.encrypted_content !== 'string' || isOpenAICiphertext(part.encrypted_content)) {
        return part;
      }
      changed = itemChanged = true;
      return { type: 'input_text', text: part.encrypted_content };
    });
    return itemChanged ? { ...item, content } : item;
  });
  return changed ? { ...body, input } : body;
}

/**
 * OpenAI rejects a `tool_search_call` whose id does not start with `tsc`. Older router builds
 * minted `ts_` ids, and threads holding them must still replay to GPT after a model switch.
 */
export function normalizeToolSearchIds(body: ResponsesBody): ResponsesBody {
  if (!Array.isArray(body.input)) return body;
  let changed = false;
  const input = body.input.map((item) => {
    if (item?.type !== 'tool_search_call' || typeof item.id !== 'string' || !item.id.startsWith('ts_')) return item;
    changed = true;
    return { ...item, id: `tsc${item.id.slice(2)}` };
  });
  return changed ? { ...body, input } : body;
}

/**
 * Claude's and Grok's thinking reaches Codex as reasoning items with a readable summary and no
 * OpenAI ciphertext. OpenAI looks such an item up by id and refuses the request, so GPT never gets them.
 */
export function dropForeignReasoning(body: ResponsesBody): ResponsesBody {
  if (!Array.isArray(body.input)) return body;
  const input = body.input.filter(item => item?.type !== 'reasoning' || isOpenAICiphertext(item.encrypted_content));
  return input.length === body.input.length ? body : { ...body, input };
}

const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions'];
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];

/** A JSON schema without its `encrypted` annotations, or the same schema when it has none. Values such as `default` and `const` are data and stay untouched. */
function withoutEncryptedMarkers(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  let changed = false;
  const next: Record<string, unknown> = { ...schema };
  if (typeof schema.encrypted === 'boolean') { delete next.encrypted; changed = true; }
  for (const key of ['items', 'additionalProperties', 'not']) {
    const mapped = withoutEncryptedMarkers(schema[key]);
    if (mapped !== schema[key]) { next[key] = mapped; changed = true; }
  }
  for (const key of SCHEMA_LISTS) {
    const list = schema[key];
    if (!Array.isArray(list)) continue;
    const mapped = list.map(withoutEncryptedMarkers);
    if (mapped.some((entry, index) => entry !== list[index])) { next[key] = mapped; changed = true; }
  }
  for (const key of SCHEMA_MAPS) {
    const map = schema[key];
    if (!isRecord(map)) continue;
    let mapChanged = false;
    const mapped: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(map)) {
      mapped[name] = withoutEncryptedMarkers(child);
      if (mapped[name] !== child) mapChanged = true;
    }
    if (mapChanged) { next[key] = mapped; changed = true; }
  }
  return changed ? next : schema;
}

/** Codex's inter-agent tools: the only ones whose `encrypted` arguments are read by another model. */
const AGENT_TOOL_NAMESPACE = 'collaboration';
const AGENT_TOOL_NAMES = new Set(['spawn_agent', 'send_message', 'followup_task', 'send_input']);

/** Inter-agent tools with plaintext arguments, or the same list when none were marked. */
function plaintextTools<T>(tools: T, inAgentNamespace = false): T {
  if (!Array.isArray(tools)) return tools;
  const mapped = tools.map((tool: unknown) => {
    if (!isRecord(tool)) return tool;
    if (tool.type === 'namespace') {
      if (tool.name !== AGENT_TOOL_NAMESPACE) return tool;
      const children = plaintextTools(tool.tools, true);
      return children === tool.tools ? tool : { ...tool, tools: children };
    }
    // Bare names only at the top level; another namespace's send_message is somebody else's tool.
    const agentTool = typeof tool.name === 'string' && AGENT_TOOL_NAMES.has(tool.name) && (inAgentNamespace || tool.namespace === undefined || tool.namespace === AGENT_TOOL_NAMESPACE);
    if (!agentTool) return tool;
    const parameters = withoutEncryptedMarkers(tool.parameters);
    return parameters === tool.parameters ? tool : { ...tool, parameters };
  });
  return (mapped.some((tool, index) => tool !== tools[index]) ? mapped : tools) as T;
}

/**
 * Codex marks inter-agent message arguments `encrypted`, so GPT writes them as OpenAI ciphertext.
 * Any agent in the chat may be a subscription model, which can only read that ciphertext by asking
 * GPT to restate it, and OpenAI refuses some restatements outright. GPT writes them as text instead.
 */
export function dropArgumentEncryption(body: ResponsesBody): ResponsesBody {
  const tools = plaintextTools(body.tools);
  let changed = tools !== body.tools;
  const input = Array.isArray(body.input)
    ? body.input.map((item) => {
        if (item?.type !== 'tool_search_output' && item?.type !== 'additional_tools') return item;
        const loaded = plaintextTools(item.tools);
        if (loaded === item.tools) return item;
        changed = true;
        return { ...item, tools: loaded };
      })
    : body.input;
  return changed ? { ...body, tools, input } : body;
}

/**
 * Accepts `{"message": string}`, optionally inside a code fence. A short message that only says
 * the payload could not be recovered is a refusal, never a task; long genuine messages may
 * mention such words.
 */
function extractAgentMessage(raw: string): string | { reason: string } {
  const body = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch {
    return { reason: 'not-json' };
  }
  if (isRecord(decoded) && decoded.unavailable === true) return { reason: 'unavailable' };
  if (!isRecord(decoded) || typeof decoded.message !== 'string' || Object.keys(decoded).length !== 1) {
    return { reason: 'wrong-shape' };
  }
  const message = decoded.message;
  if (!message.trim()) return { reason: 'empty' };
  if (message.length < 400 && REFUSAL.test(message)) return { reason: 'refusal' };
  return message;
}

type UpstreamCall = (body: ResponsesBody, signal?: AbortSignal) => Promise<Response>;
export type BridgeRefusal = { error: UpstreamStatusError; until: number };
export type BridgeFlight = { promise: Promise<string>; controller: AbortController; users: number; done: boolean };

/** Reads OpenAI ciphertext through GPT once per payload, caching each result sealed on disk. */
export class CompactionBridge {
  constructor(
    private readonly codec: SummaryCodec,
    private readonly dir: string,
    private readonly fetchUpstream: UpstreamCall,
    private readonly models: readonly string[] = DEFAULT_BRIDGE_MODELS,
    private readonly flights: { scope: string; jobs: Map<string, BridgeFlight>; refusals?: Map<string, BridgeRefusal> } = { scope: '', jobs: new Map(), refusals: new Map() },
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /** The text of an OpenAI-encrypted compaction. */
  summary(encrypted: string, signal?: AbortSignal): Promise<string> {
    // Old cache files did not prove successful completion; restore them once under the new policy.
    const key = sha256(`completed-summary-v2:${encrypted}`);
    return this.once(key, signal, jobSignal => this.load(key, encrypted, jobSignal));
  }

  /** The text of an encrypted message from a GPT subagent. */
  agentText(item: ResponseInputItem, encrypted: string, signal?: AbortSignal): Promise<string> {
    const agentItem = { ...item, content: [{ type: 'encrypted_content', encrypted_content: encrypted }] };
    const key = sha256(`agent-message-v4${JSON.stringify(agentItem)}`);
    return this.once(key, signal, jobSignal => this.load(key, encrypted, jobSignal, agentItem));
  }

  /** Concurrent requests for the same payload share one upstream call. */
  private async once(key: string, signal: AbortSignal | undefined, job: (signal: AbortSignal) => Promise<string>): Promise<string> {
    signal?.throwIfAborted();
    const flightKey = `${this.flights.scope}:${key}`;
    const jobs = this.flights.jobs;
    let pending = jobs.get(flightKey);
    if (pending?.controller.signal.aborted) { jobs.delete(flightKey); pending = undefined; }
    if (!pending) {
      const controller = new AbortController();
      const current: BridgeFlight = { controller, users: 0, done: false, promise: Promise.resolve('') };
      current.promise = job(controller.signal).finally(() => {
        current.done = true;
        if (jobs.get(flightKey) === current) jobs.delete(flightKey);
      });
      pending = current;
      jobs.set(flightKey, pending);
    }
    pending.users++;
    try { return await abortable(pending.promise, signal); }
    finally { if (--pending.users === 0 && !pending.done) pending.controller.abort(); }
  }

  private async load(key: string, encrypted: string, signal: AbortSignal, agentItem?: ResponseInputItem): Promise<string> {
    signal.throwIfAborted();
    const file = Bun.file(join(this.dir, `${key}.cap`));
    if (await file.exists()) return this.codec.open(await file.text());
    const refusalKey = `${this.flights.scope}:${key}`;
    const refusals = this.flights.refusals;
    const remembered = refusals?.get(refusalKey);
    if (remembered && remembered.until > Date.now()) throw remembered.error;
    if (remembered) refusals?.delete(refusalKey);

    // Ciphertext is readable only by the OpenAI account that wrote it: a helper on a work account
    // writes messages its personal-account parent cannot read. Try every GPT account in order.
    let lastStatus = 0;
    let lastError: unknown;
    let refusal: UpstreamStatusError | undefined;
    // A stream that broke mid-read is transient: retrying the turn may succeed, so it outranks a refusal.
    let dropped: Error | undefined;
    // The first classified status (the caller's own account goes first) outranks later accounts' failures.
    const note = (error: unknown) => { if (!(lastError instanceof UpstreamStatusError)) lastError = error; };
    for (const model of this.models) {
      signal.throwIfAborted();
      let response: Response;
      try {
        response = await this.fetchUpstream({
          model,
          instructions: BRIDGE_INSTRUCTIONS,
          input: [
            agentItem ?? { type: 'compaction', encrypted_content: encrypted },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: agentItem ? AGENT_PROMPT : SUMMARY_PROMPT }] },
          ],
          tools: [],
          tool_choice: 'auto',
          parallel_tool_calls: false,
          store: false,
          stream: true,
          include: [],
        }, signal);
      } catch (error) {
        signal.throwIfAborted();
        log.warn('bridge-upstream-error', { model, error: error instanceof Error ? error.name : 'unknown' });
        const transport = transportError(error);
        if (transport) dropped ??= transport;
        else note(error);
        continue;
      }
      lastStatus = response.status;
      if (!response.ok) {
        const { detail, fields } = await upstreamFailure(response);
        log.warn('bridge-upstream', { model, status: response.status, code: fields.code, type: fields.type });
        const failure = new UpstreamStatusError(`OpenAI history restoration failed${detail ? `: ${detail}` : ''}`, response.status, fields);
        if (isRestorationRefusal(failure)) refusal ??= failure;
        else if (response.status === 401 || response.status === 403 || response.status === 429) note(new UpstreamStatusError('OpenAI history restoration unavailable', response.status, fields));
        else if (response.status >= 500) note(failure);
        continue;
      }

      let text = '';
      let terminal: StreamEvent | undefined;
      try {
        await sseEvents(response, (event) => {
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') text += event.delta;
          if (['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event.type)) terminal = event;
        });
      } catch (error) {
        signal.throwIfAborted();
        log.warn('bridge-upstream-error', { model, error: error instanceof Error ? error.name : 'unknown' });
        dropped ??= transportError(error) ?? (error instanceof Error ? error : new Error('stream failed'));
        continue;
      }
      signal.throwIfAborted();
      if (!terminal || terminal.type !== 'response.completed' || !isRecord(terminal.response) || terminal.response.status !== 'completed') {
        const failure = upstreamStreamFailure(terminal ?? { type: 'error' }, 'history restoration');
        log.warn('bridge-upstream-failed', { model, status: failure.status, code: failure.fields.code, type: failure.fields.type });
        if (isRestorationRefusal(failure)) refusal ??= failure;
        else note(failure);
        continue;
      }
      if (!text.trim()) continue;
      if (agentItem) {
        const verdict = extractAgentMessage(text);
        if (typeof verdict !== 'string') {
          log.warn('bridge-agent-reject', { model, reason: verdict.reason, chars: text.length });
          continue;
        }
        text = verdict;
      }
      signal.throwIfAborted();
      await Bun.write(file, this.codec.seal(text));
      log.info('bridge-summary', { model, chars: text.length });
      return text;
    }

    // The caller's own quota, auth or server error outranks a refusal: its account never got to try.
    if (lastError instanceof UpstreamStatusError) throw lastError;
    if (dropped) throw dropped;
    if (refusal) {
      // Every account was tried. Asking again soon gets the same answer, so remember it briefly (memory only, per credential scope).
      if (refusals) {
        const now = Date.now();
        for (const [key, entry] of refusals) if (entry.until <= now) refusals.delete(key);
        if (refusals.size >= MAX_REMEMBERED_REFUSALS) refusals.delete(refusals.keys().next().value!);
        refusals.set(refusalKey, { error: refusal, until: now + REFUSAL_TTL_MS });
      }
      throw refusal;
    }
    if (agentItem) {
      throw new BackendError(
        `Encrypted GPT helper task could not be restored (HTTP ${lastStatus}); no task was sent to the subscription model`,
      );
    }
    throw new Error(`OpenAI compaction could not be bridged for a subscription model (HTTP ${lastStatus}); continue this chat with GPT`);
  }
}

const REFUSAL_TTL_MS = 60 * 60_000;
const MAX_REMEMBERED_REFUSALS = 1_000;

/** OpenAI's content checks rejected the restatement itself, not the account, network or request shape. */
const isRestorationRefusal = (error: unknown): error is UpstreamStatusError =>
  isSafetyRefusal(error) || (error instanceof UpstreamStatusError && error.fields.code === 'invalid_prompt' && /flagged|usage polic/i.test(error.message));

/** A message travelling up the tree (a helper's update or report to an ancestor); a task going down stays fail-closed. */
const isReportToAncestor = (item: ResponseInputItem): boolean =>
  typeof item.author === 'string' && typeof item.recipient === 'string' && item.author.startsWith(`${item.recipient.replace(/\/$/, '')}/`);

/** Stands in for a helper message OpenAI will not restate, so the turn goes on without it. */
function refusedAgentText(item: ResponseInputItem): string {
  const sender = typeof item.author === 'string' && item.author ? item.author : 'the sending agent';
  return `[This message from ${sender} was written as OpenAI ciphertext, and OpenAI declined to restate it for this model (invalid_prompt). Its content is unknown. If it matters, ask ${sender} to send it again; resent messages arrive as plain text.]`;
}

/** Replaces GPT-encrypted subagent messages with readable text for a subscription model. */
export async function restoreAgentMessages(
  input: ResponseInputItem[],
  bridge: CompactionBridge | undefined,
  signal?: AbortSignal,
): Promise<ResponseInputItem[]> {
  const restored: ResponseInputItem[] = [];
  for (const item of input) {
    if (item?.type !== 'agent_message' || !Array.isArray(item.content)) {
      restored.push(item);
      continue;
    }
    const content: ResponseContentPart[] = [];
    for (const part of item.content) {
      if (part?.type === 'encrypted_content' && isOpenAICiphertext(part.encrypted_content)) {
        if (!bridge) throw new BackendError('Encrypted GPT helper task restoration unavailable');
        try {
          content.push({ type: 'input_text', text: await bridge.agentText(item, part.encrypted_content, signal) });
        } catch (error) {
          if (!isRestorationRefusal(error) || !isReportToAncestor(item)) throw error;
          log.warn('bridge-agent-refused', { author: item.author, recipient: item.recipient });
          content.push({ type: 'input_text', text: refusedAgentText(item) });
        }
      } else {
        content.push(part);
      }
    }
    restored.push({ ...item, content });
  }
  return restored;
}
