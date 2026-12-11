// The router Codex talks to. GPT requests go to ChatGPT unchanged; subscription models run
// locally. Both share one conversation, so chats can switch model mid-thread.
import { streamBufferBytes, SlowConsumerError } from '../protocol/buffer';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { onClaudeRateLimit, primaryClaudeAccount } from '../backends/claude';
import { claudeLimits, claudeUsageSnapshot, type ClaudeUsage } from '../backends/claude-limits';
import { loadSmartConfig, SmartRouter, type Eligibility } from './smart-route';
import { loadUsageSources, UsagePoller } from './usage-poller';
import { AutoFailover, type AutoRouting } from './auto-failover';
import { BackendError, terminalEvent } from '../backends/contract';
import { assertRoutable, backendFor, isLocalModel, claudeAccounts, servesHostedTools } from '../backends/registry';
import { isRecord, randomId, sha256, type JsonRecord } from '../json';
import { log, logSafe } from '../log';
import { responseObject, streamResponse } from '../protocol/output';
import { pendingEnvelope, pendingRelay, pendingResponse, pendingStream, startHeartbeat } from '../protocol/pending';
import { decodeBody, MAX_BODY_BYTES, sseEvents } from '../protocol/stream';
import { forcedHostedToolType, hostedToolTypes, validateControls, requestTools, toolDescriptors } from '../protocol/prompt';
import { assertToolDescriptions } from '../protocol/native-tools';
import { EMPTY_OUTPUT, type OutputItem, type ResponseInputItem, type ResponseObject, type ResponsesBody, type StreamEvent, type ToolCall } from '../protocol/types';
import { abortable, failureStream, transportError, transportFailureEvent } from '../transport';
import { upstreamAdmission } from './admission';
import { NativeAuth } from './auth';
import { AccountUpstream, accountModel, standardPrimaryFetch, type AccountOptions } from './account-upstream';
import { CompactionBridge, DEFAULT_BRIDGE_MODELS, dropForeignReasoning, normalizeAgentPayloads, normalizeToolSearchIds, restoreAgentMessages, type BridgeFlight, type BridgeRefusal } from './bridge';
import { compactRequest, fallbackSummary, portableSummary, SummaryCodec } from './capsule';
import { HistoryCache, HistoryMiss } from './history';
import { CompletedItems, completionObserver, observeResponse } from './response-history';
import { localResponse, prewarmLocal } from './local';
import { connectUpstream, idleDeadline, isSafetyRefusal, jsonHeaders, postJson, relay, UPSTREAM_URL, type UpstreamErrorFields, type UpstreamFetch, upstreamFailure, upstreamHeaders, upstreamStreamFailure, UpstreamStatusError, watchBody } from './upstream';
import { UpstreamSession, type UpstreamSessionOptions } from './upstream-session';

export type RouterOptions = {
  port: number;
  /** Codex's auth.json; requests must present the token stored there. */
  authFile: string;
  /** The model catalog served at /v1/models. */
  catalog: string;
  /** 32-byte key for compaction capsules. Without it, compaction for subscription models is off. */
  summaryKeyFile?: string;
  upstreamFetch?: UpstreamFetch;
  /** Whole-request cap for GPT calls; long compactions can exceed several minutes. */
  upstreamTimeoutMs?: number;
  /** Progress cadence for buffered subscription responses. */
  heartbeatMs?: number;
  bridgeModels?: readonly string[];
  secondaryAccount?: AccountOptions;
  additionalAccounts?: readonly AccountOptions[];
  primaryStandard?: boolean;
  /** Embedded clients can provide their own live account-health source. */
  autoRouting?: AutoRouting;
  /** Keep native GPT continuations on their client's own upstream WebSocket. */
  upstreamWebSocket?: boolean;
  /** Transport injection for tests; production always connects to the native Codex backend. */
  upstreamSocket?: UpstreamSessionOptions['socket'];
};

const RESPONSE_PATHS = new Set(['/v1/responses', '/v1/responses/compact', '/v1/responses/lite']);
/** Native Codex tools that share the provider base URL. Bodies (including multipart) pass through. */
const PASSTHROUGH_PATHS = new Set(['/v1/alpha/search', '/v1/images/generations', '/v1/images/edits']);
const BRIDGE_TIMEOUT_MS = 300_000;

/** Error messages written by the router itself, safe to show the user verbatim. */
const HTTP_VISIBLE = /^(Request too large|Request body|Unsupported|Previous|Missing request|OpenAI-encrypted history|OpenAI compaction|Compaction produced)/;
// Faults in the request itself are 400 (never retried); faults bridging to OpenAI stay 502 so Codex retries.
const CLIENT_FAULT = /^(Request |Missing request|Unsupported)/;
const WS_VISIBLE = /^(OpenAI-encrypted history|OpenAI compaction|Compaction produced|Unsupported|Previous)/;
/** Native Codex treats its own internal errors as retryable; so does the router (a 500 is retried, a 400 is not). */
const INTERNAL_FAILURE = 'Internal router error; Codex will retry.';

/** `interrupt` is aborted by `response.interrupt` for `responseId`, the turn Codex last saw created. */
type SocketData = { headers: Headers; busy: boolean; abort?: AbortController; interrupt?: AbortController; responseId?: string; upstream?: UpstreamSession };
/** A `response.interrupt` frame is tiny; larger frames are never parsed twice. */
const INTERRUPT_MAX_BYTES = 4096;

/** The `response_id` of a `response.interrupt` frame, or undefined for any other message. */
function interruptTarget(data: string | Buffer): string | undefined {
  if (typeof data !== 'string' || data.length > INTERRUPT_MAX_BYTES || !data.includes('response.interrupt')) return undefined;
  try {
    const message: unknown = JSON.parse(data);
    if (!isRecord(message) || message.type !== 'response.interrupt') return undefined;
    return typeof message.response_id === 'string' ? message.response_id : '';
  } catch { return undefined; }
}

/** What a turn stopped by `response.interrupt` finishes as; Codex continues from its id. */
function interruptedResponse(response: ResponseObject, output: OutputItem[]): ResponseObject {
  return { ...response, output, status: 'incomplete', incomplete_details: { reason: 'interrupted' } };
}

const isCompaction = (body: ResponsesBody) =>
  Array.isArray(body.input) && body.input.some((item) => item.type === 'compaction_trigger');

function invalidRequest(message: string, status = 400): Response {
  return Response.json({ error: { type: 'invalid_request_error', message } }, { status });
}

// Subscription quota refusals deliberately stay terminal `invalid_prompt` failures with our own message
// rather than a ChatGPT-shaped 429 `usage_limit_reached`: native Codex discards the body message for
// that shape and renders its generic ChatGPT usage-limit copy, which would hide which model is capped.

/**
 * The error body for an upstream failure, typed so Codex retries 5xx and not 4xx. OpenAI's own
 * classifying fields win, so native still recognises a usage limit, cyber-policy flag or overload.
 */
function upstreamFailureBody(status: number, message: string, fields: UpstreamErrorFields = {}) {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return { type, code: type, ...fields, message };
}

/**
 * An upstream refusal delivered inside an already-open stream (the status line is gone). 5xx keeps
 * `server_error` so Codex retries; a 4xx without a native classifying code is `invalid_prompt`, the
 * terminal code that shows OpenAI's message verbatim instead of retrying.
 */
function upstreamFailedEvent(status: number, message: string, fields: UpstreamErrorFields = {}) {
  const body = upstreamFailureBody(status, message, fields);
  const code = status >= 500 ? 'server_error' : typeof fields.code === 'string' ? fields.code : 'invalid_prompt';
  return { type: 'response.failed', sequence_number: 0, response: { id: randomId('resp'), status: 'failed', error: { ...body, code } } };
}

function errorPrefix(error: unknown, pattern: RegExp): string | undefined {
  return error instanceof Error && pattern.test(error.message) ? error.message : undefined;
}

function messageText(items: OutputItem[]): string {
  return items
    .filter((item) => item.type === 'message')
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .filter((part): part is { type: string; text: string } => isRecord(part) && part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/** Persists the Claude plan snapshot so a restart still refuses an exhausted model up front. */
function trackClaudeUsage(file: string): void {
  try {
    claudeLimits.restore(JSON.parse(readFileSync(file, 'utf8')) as ClaudeUsage);
  } catch {}
  onClaudeRateLimit((info) => {
    void Bun.write(file, JSON.stringify(claudeUsageSnapshot(info), null, 2)).catch(() => {});
  });
}

export function startRouter(options: RouterOptions) {
  const auth = new NativeAuth(options.authFile);
  const history = new HistoryCache();
  const base: UpstreamFetch = options.upstreamFetch ?? ((url, init) => fetch(url, init));
  const accountOptions = [...(options.secondaryAccount ? [options.secondaryAccount] : []), ...(options.additionalAccounts ?? [])];
  const accounts = accountOptions.map(account => new AccountUpstream(account, base));
  const admit = upstreamAdmission();
  const withPolicy = (transport: UpstreamFetch): UpstreamFetch => {
    const bounded = admit(transport);
    const routed = accounts.reduce((transport, account) => account.withTransport(transport), bounded);
    return options.primaryStandard ? standardPrimaryFetch(routed) : routed;
  };
  const upstreamFetch = withPolicy(base);
  const timeoutMs = options.upstreamTimeoutMs ?? 900_000;

  const stateDir = options.summaryKeyFile ? dirname(options.summaryKeyFile) : undefined;
  const codec = options.summaryKeyFile ? new SummaryCodec(readFileSync(options.summaryKeyFile)) : undefined;
  if (stateDir) {
    trackClaudeUsage(join(stateDir, 'claude-usage.json'));
    for (const { account, prefix } of claudeAccounts) {
      const file = join(stateDir, `claude-${prefix}-usage.json`);
      try { account.limits.restore(JSON.parse(readFileSync(file, 'utf8')) as ClaudeUsage); } catch {}
      account.onRateLimit(info => { void Bun.write(file, JSON.stringify(claudeUsageSnapshot(info), null, 2)).catch(() => {}); });
    }
  }

  // Auto models: deterministic per-request account balancing from live usage (smart-routes.json).
  const smartConfig = stateDir ? loadSmartConfig(stateDir) : undefined;
  const smartSettings: unknown = smartConfig && stateDir ? JSON.parse(readFileSync(join(stateDir, 'smart-routes.json'), 'utf8')) : undefined;
  const authCommand = (key: string): string[] | undefined => {
    const value: unknown = isRecord(smartSettings) ? smartSettings[key] : undefined;
    return Array.isArray(value) && value.length && value.every(part => typeof part === 'string' && part.length) ? value as string[] : undefined;
  };
  const claudeProfiles = [primaryClaudeAccount, ...claudeAccounts.map(entry => entry.account)];
  const usagePoller = smartConfig && stateDir
    ? new UsagePoller(loadUsageSources(isRecord(smartSettings) ? smartSettings.usage : undefined), stateDir, 60_000, {
      authFailureCommand: authCommand('authFailureCommand'), authRecoveryCommand: authCommand('authRecoveryCommand'),
      readClaudeUsage: configDir => {
        const account = claudeProfiles.find(account => account.options.configDir === configDir);
        if (!account) return Promise.reject(new Error('Usage profile is not configured'));
        return account.readUsage();
      },
      probeClaudeLimits: configDir => {
        const account = claudeProfiles.find(account => account.options.configDir === configDir);
        if (!account) return Promise.reject(new Error('Usage profile is not configured'));
        return account.probeLimits();
      },
    }).start()
    : undefined;
  const smart = options.autoRouting?.router ?? (smartConfig && usagePoller ? new SmartRouter(smartConfig, () => usagePoller.snapshots()) : undefined);
  const auto = options.autoRouting ?? (smart && usagePoller ? { router: smart, authFailed: (usage: string) => usagePoller.markAuthFailure(usage), refreshUsage: () => usagePoller.refreshForAdmission() } : undefined);
  const failover = auto ? new AutoFailover(auto) : undefined;
  /** Hosted tools (web_search, image_generation, ...) run on native OpenAI accounts; Claude also runs
   * web_search, with Anthropic's own search. Codex offers
   * web_search (and often image_generation) on every turn, so an offered hosted tool only prefers a native
   * account; a local backend drops it when none is usable. Only a tool_choice that forces one is a hard
   * requirement (Dec 5: treating offered tools as required failed every auto Claude turn). */
  const eligibleFor = (raw: JsonRecord): Eligibility | undefined => {
    const hosted = hostedToolTypes(raw);
    if (!hosted.length) return undefined;
    const forced = forcedHostedToolType(raw);
    // A forced tool is a requirement any backend that runs it can meet (Claude runs web_search with
    // Anthropic's own search). Offered tools keep preferring native accounts, so routing is unchanged.
    const needed = forced?.split(', ');
    const check: Eligibility = candidate => isLocalModel(candidate.slug) && !(needed && servesHostedTools(candidate.slug, needed)) ? `cannot run OpenAI-hosted tools (${forced ?? hosted.join(', ')})` : undefined;
    if (!forced) check.optional = true;
    return check;
  };
  const conversationFor = (raw: JsonRecord, headers: Headers) => typeof raw.prompt_cache_key === 'string' ? raw.prompt_cache_key : headers.get('session_id') ?? headers.get('conversation_id') ?? undefined;

  /** Replaces an auto slug with the chosen account's slug; a moved conversation drops account-bound reasoning. */
  async function routeAuto(raw: JsonRecord, headers: Headers, signal: AbortSignal): Promise<JsonRecord> {
    if (!smart?.isAuto(raw.model)) return raw;
    await abortable(usagePoller?.ensureFresh() ?? Promise.resolve(), signal);
    const conversation = conversationFor(raw, headers);
    // Normalize using a provisional account, then queue/reserve at dispatch inside the progress
    // stream. Waiting here hid progress and prevented Stop while other chats held the allowance.
    signal.throwIfAborted();
    const eligible = eligibleFor(raw);
    const { slug, switched, scores } = smart.resolve(raw.model, conversation, false, false, eligible);
    if (raw.generate !== false) logSafe('smart-route', { auto: raw.model, slug, switched, scores: scores.map(s => `${s.slug}:${s.usable ? s.score.toFixed(2) : 'x'}:${s.reason}`).join(' ') });
    // Only worth a line when a native account was on the route but unusable (all-local routes always drop them).
    if (raw.generate !== false && eligible?.optional && isLocalModel(slug) && !servesHostedTools(slug, hostedToolTypes(raw)) && scores.some(s => !isLocalModel(s.slug))) logSafe('smart-route-hosted-dropped', { auto: raw.model, slug, tools: hostedToolTypes(raw).join(' ') });
    const routed: JsonRecord = { ...raw, model: slug };
    if (switched && Array.isArray(raw.input)) routed.input = raw.input.filter(item => !(isRecord(item) && item.type === 'reasoning'));
    return routed;
  }

  const bridgeFlights = new Map<string, BridgeFlight>();
  const bridgeRefusals = new Map<string, BridgeRefusal>();
  /** What history remembers for a request whose GPT helper messages were restated for a subscription model. */
  const historyInputs = new WeakMap<ResponsesBody, ResponseInputItem[]>();
  const remember = (body: ResponsesBody, response: Parameters<typeof history.remember>[1], keep?: (item: ResponseInputItem) => boolean) => {
    const input = historyInputs.get(body) ?? body.input;
    const kept = keep && Array.isArray(input) ? input.filter(keep) : input;
    history.remember(kept === body.input ? body : { ...body, input: kept }, response);
  };
  // The caller's own account first, then each secondary GPT account, which may have written the ciphertext.
  const primaryBridgeModels = options.bridgeModels ?? DEFAULT_BRIDGE_MODELS;
  const bridgeModels = [
    ...primaryBridgeModels,
    ...accountOptions.flatMap(account => (account.models ?? primaryBridgeModels).map(model => `${account.prefix}-${model}`)),
  ];

  /** A bridge that reads OpenAI ciphertext with the caller's own credentials. */
  const bridgeFor = (headers: Headers): CompactionBridge | undefined => {
    if (!codec || !stateDir) return undefined;
    const forwarded = jsonHeaders(headers, { stripCodexMetadata: true });
    // Only identical effective request contexts share a flight; keep credentials out of its key.
    const scope = sha256(JSON.stringify(Array.from(forwarded.entries()).sort(([a], [b]) => a.localeCompare(b))));
    const call = (body: ResponsesBody, signal?: AbortSignal) =>
      postJson(upstreamFetch, '/responses', forwarded, body, signal ? AbortSignal.any([signal, AbortSignal.timeout(BRIDGE_TIMEOUT_MS)]) : AbortSignal.timeout(BRIDGE_TIMEOUT_MS));
    return new CompactionBridge(codec, join(stateDir, 'bridged'), call, bridgeModels, { scope, jobs: bridgeFlights, refusals: bridgeRefusals });
  };

  /** Validates routing, expands history and makes GPT-only content readable for the target model. */
  async function normalizeBody(raw: JsonRecord, headers: Headers, signal: AbortSignal): Promise<ResponsesBody> {
    const body = raw as ResponsesBody;
    assertRoutable(body.model);
    if (!isLocalModel(body.model)) for (const account of accountOptions) accountModel(body.model, account.prefix, account.models);
    const backend = backendFor(body.model);
    if (body.generate !== false && backend && typeof body.model === 'string') {
      backend.assertAvailable?.(backend.models[body.model] as string);
    }
    const withList = typeof body.input === 'string' ? { ...body, input: [{ role: 'user', content: body.input }] } : body;
    let expanded = normalizeToolSearchIds(normalizeAgentPayloads(history.expand(withList)));
    if (body.generate !== false && backend) {
      // A forced hosted tool the backend runs itself (Claude's web search) is not a client tool_choice.
      const forced = forcedHostedToolType(expanded);
      validateControls(forced && servesHostedTools(body.model, forced.split(', ')) ? { ...expanded, tool_choice: undefined } : expanded);
      assertToolDescriptions(toolDescriptors(requestTools(expanded)));
      backend.assertRequestControls?.(expanded);
    }
    // Codex's tool schemas reach OpenAI untouched: it rejects a reserved tool (collaboration.*) whose schema differs.
    if (!isLocalModel(body.model)) expanded = dropForeignReasoning(expanded);
    if (!codec || body.generate === false) return expanded;

    const local = isLocalModel(body.model);
    const bridge = bridgeFor(headers);
    const originals = new Map<ResponseInputItem, ResponseInputItem>();
    if (local && Array.isArray(expanded.input)) {
      const restored = await restoreAgentMessages(expanded.input, bridge, signal);
      restored.forEach((item, index) => { const original = (expanded.input as ResponseInputItem[])[index]; if (original && item !== original) originals.set(item, original); });
      expanded = { ...expanded, input: restored };
    }
    const unwrapped = await codec.unwrap(expanded, local, bridge && ((encrypted) => bridge.summary(encrypted, signal)));
    // History keeps GPT's original ciphertext: a later GPT turn can read it, and a later restoration may succeed.
    if (originals.size && Array.isArray(unwrapped.input)) historyInputs.set(unwrapped, unwrapped.input.map(item => originals.get(item) ?? item));
    return unwrapped;
  }

  async function normalize(raw: JsonRecord, headers: Headers, signal: AbortSignal): Promise<ResponsesBody> {
    const started = performance.now();
    try {
      const body = await normalizeBody(await routeAuto(raw, headers, signal), headers, signal);
      if (smart?.isAuto(raw.model)) failover?.track(body, raw.model, conversationFor(raw, headers), eligibleFor(raw));
      return body;
    }
    catch (error) {
      // Refusals before dispatch reach Codex only; keep a record (our own messages, never model text).
      if (raw.generate !== false && !signal.aborted) logSafe('request-refused', { model: raw.model, error: error instanceof BackendError ? error.message : error instanceof Error ? error.name : 'unknown' });
      throw error;
    }
    finally { logSafe('request-normalized', { ms: Math.round(performance.now() - started), local: isLocalModel(raw.model) }); }
  }

  const runAccount = <T>(body: ResponsesBody, signal: AbortSignal | undefined, attempt: () => Promise<T>, exposed?: () => boolean): Promise<T> =>
    failover ? failover.run(body, signal, attempt, exposed) : attempt();
  const runLocal: typeof localResponse = (body, signal, localOptions = {}) => {
    let exposed = false;
    const sink = localOptions.sink;
    // Account changes must not replay even reasoning. Preserve the backend's existing same-account
    // network retry semantics (`started` tracks text/tools) while tracking this stricter boundary.
    const guarded = sink && {
      get started() { return sink.started; },
      text(delta: string) { if (delta) exposed = true; sink.text(delta); },
      reasoning(delta: string) { if (delta && sink.reasoning) exposed = true; sink.reasoning?.(delta); },
      call(call: ToolCall) { if (sink.call) exposed = true; sink.call?.(call); },
      ...(sink.snapshot ? { snapshot: () => sink.snapshot!() } : {}),
    };
    return runAccount(body, signal, () => localResponse(body, signal, { ...localOptions, sink: guarded }), () => exposed || sink?.started === true);
  };

  /** Produces a compaction item: a sealed capsule holding the summary and verbatim requests. */
  /**
   * `offline` enables the shared outage policy: the OpenAI connect phase (or the local backend) is
   * retried until it answers, and `offline()` is invoked on the first failed attempt so the caller
   * can start progress frames. Without it, one attempt: the caller keeps HTTP status semantics and
   * decides itself whether to go pending.
   */
  async function compact(body: ResponsesBody, headers: Headers, signal: AbortSignal, offline?: () => void): Promise<ResponseObject> {
    try {
      return await summarize(body, headers, signal, offline);
    } catch (error) {
      // A refused summarizer would otherwise wedge the chat: every retry resends the same flagged
      // transcript. Seal a model-free handoff instead (verbatim requests, receipts, recent replies).
      if (!codec || signal.aborted || !isSafetyRefusal(error)) throw error;
      const input = Array.isArray(body.input) ? body.input : [];
      log.warn('compact-safety-fallback', { status: (error as UpstreamStatusError).status, code: String((error as UpstreamStatusError).fields.code ?? '') });
      return {
        id: randomId('resp'),
        object: 'response',
        status: 'completed',
        model: body.model,
        output: [{ id: randomId('cmp'), type: 'compaction', encrypted_content: codec.seal(portableSummary(fallbackSummary(input), input)) }],
      } as ResponseObject;
    }
  }

  async function summarize(body: ResponsesBody, headers: Headers, signal: AbortSignal, offline?: () => void): Promise<ResponseObject> {
    signal.throwIfAborted();
    if (!codec) throw new Error('Local compaction key unavailable');
    const input = Array.isArray(body.input) ? body.input : [];
    portableSummary('', input); // Fail before spending a generation if the requests cannot fit.
    const request = compactRequest(body);
    failover?.inherit(body, request);

    let response: ResponseObject | undefined;
    const streamedItems = new CompletedItems();
    let streamedText = '';
    let terminal: StreamEvent | undefined;
    if (isLocalModel(body.model)) {
      response = await runLocal(request, signal, { reconnect: offline !== undefined });
    } else {
      const { type: _type, previous_response_id: _previous, ...clean } = request;
      // Streamed like other turns, so bound silence rather than total time; native allows long compactions.
      const idle = idleDeadline(signal, timeoutMs);
      const forwarded = jsonHeaders(headers, { stripCodexMetadata: true });
      const upstream = await runAccount(request, signal, () => watchBody(offline
        ? connectUpstream(upstreamFetch, '/responses', forwarded, { ...clean, model: request.model, input: request.input }, idle, signal, offline)
        : postJson(upstreamFetch, '/responses', forwarded, { ...clean, model: request.model, input: request.input }, idle.signal, idle.touch), idle));
      if (!upstream.ok) {
        const { detail, fields } = await upstreamFailure(upstream);
        log.warn('compact-upstream', { status: upstream.status, detail_chars: detail.length });
        throw new UpstreamStatusError(`OpenAI compaction request failed HTTP ${upstream.status}${detail ? `: ${detail}` : ''}`, upstream.status, fields);
      }
      await sseEvents(upstream, (event) => {
        if (event.type === 'response.output_item.done' && isRecord(event.item)) streamedItems.add(event.item as OutputItem, event.output_index);
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') streamedText += event.delta;
        if (event.type === 'response.completed' && isRecord(event.response)) response = event.response as ResponseObject;
        if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') terminal = event;
      });
      if (terminal && terminal.type !== 'response.incomplete') {
        const failure = upstreamStreamFailure(terminal, 'compaction');
        log.warn('compact-failed', { terminal: terminal.type, status: failure.status, classified: failure.fields.code !== undefined });
        throw failure;
      }
      // An incomplete summary (e.g. the output cap) still carries the work so far, and the capsule keeps
      // the verbatim requests beside it, so it is used rather than failing the whole compaction.
      if (terminal && isRecord(terminal.response)) response = terminal.response as ResponseObject;
    }

    signal.throwIfAborted();
    const items = response?.output?.length ? response.output : streamedItems.snapshot();
    const summary = messageText(items) || streamedText;
    if (!response || !summary) {
      log.warn('compact-output', { items: items.length, terminal: terminal?.type ?? 'response.completed' });
      // An empty reply is a model hiccup, not a fault in the request: 502 so Codex retries it.
      throw new UpstreamStatusError('Compaction produced no continuation summary; Codex will retry', 502);
    }
    if (terminal) {
      const details = isRecord(response.incomplete_details) ? response.incomplete_details : {};
      log.warn('compact-incomplete', { output_limit: details.reason === 'max_output_tokens', interrupted: details.reason === 'interrupted', chars: summary.length });
    }
    const compacted: ResponseObject = {
      ...response,
      status: 'completed',
      output: [{ id: randomId('cmp'), type: 'compaction', encrypted_content: codec.seal(portableSummary(summary, input)) }],
    };
    return compacted;
  }

  const pendingFailure = (error: unknown): Record<string, unknown> => {
    const network = transportError(error);
    if (network) return transportFailureEvent(network);
    if (error instanceof BackendError) return terminalEvent(error);
    if (error instanceof UpstreamStatusError) return upstreamFailedEvent(error.status, error.message, error.fields);
    // An unexpected router/backend exception mid-stream: retryable, like native Codex's own internal errors.
    logSafe('pending-internal-error', { error: error instanceof Error });
    return { type: 'response.failed', sequence_number: 0, response: { id: randomId('resp'), status: 'failed', error: { code: 'server_error', message: INTERNAL_FAILURE } } };
  };

  async function handleHttp(req: Request, path: string): Promise<Response> {
    if (req.method !== 'POST') return invalidRequest('Unsupported method', 405);
    let streaming = false;
    try {
      const raw = await decodeBody(req);
      streaming = raw.stream === true;
      const body = await normalize(raw, req.headers, req.signal);
      if (isCompaction(body)) {
        const pendingCompaction = () => pendingStream(body, signal => compact(body, req.headers, signal, () => {}), req.signal, pendingFailure, response => remember(body, response), options.heartbeatMs);
        if (body.stream && isLocalModel(body.model)) return pendingCompaction();
        if (body.stream) {
          // GPT compaction keeps OpenAI's real status on the first attempt; only an outage before any
          // answer switches the same request to the pending stream, where it waits for the network.
          try { const response = await compact(body, req.headers, req.signal); remember(body, response); return streamResponse(response); }
          catch (error) {
            if (!transportError(error)?.reconnectable || req.signal.aborted) throw error;
            log.warn('upstream-offline', { path: 'compact' });
            return pendingCompaction();
          }
        }
        const response = await compact(body, req.headers, req.signal);
        remember(body, response);
        return Response.json(response);
      }
      if (isLocalModel(body.model)) {
        if (path !== '/v1/responses') return invalidRequest('Use Codex local compaction for subscription models');
        if (body.stream) return pendingStream(body, (signal, sink) => runLocal(body, signal, { sink }), req.signal, pendingFailure, response => { if (body.generate !== false) remember(body, response); }, options.heartbeatMs);
        // Plain JSON has no channel for progress frames, so it fails like a native request would.
        const response = await runLocal(body, req.signal, { reconnect: false });
        if (body.generate !== false) remember(body, response);
        return Response.json(response);
      }
      const headers = jsonHeaders(req.headers, { eventStream: false });
      const idle = idleDeadline(req.signal, timeoutMs);
      const upstreamPath = path.slice(3);
      if (streaming && failover?.tracked(body)) {
        idle.done();
        return pendingRelay(body, signal => runAccount(body, signal, () => {
          // Time upstream silence from dispatch, excluding the local admission queue.
          const pendingIdle = idleDeadline(signal, timeoutMs);
          return watchBody(connectUpstream(upstreamFetch, upstreamPath, headers, body, pendingIdle, signal), pendingIdle);
        }).then(response => observeResponse(response, response => remember(body, response))), req.signal, pendingFailure, async response => {
          const { detail, fields } = await upstreamFailure(response);
          return upstreamFailedEvent(response.status, `OpenAI returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`, fields);
        }, options.heartbeatMs);
      }
      try {
        return relay(observeResponse(await runAccount(body, idle.signal, () => watchBody(postJson(upstreamFetch, upstreamPath, headers, body, idle.signal, idle.touch), idle)), response => remember(body, response)));
      } catch (error) {
        // Offline before any upstream byte: keep this request pending with progress frames instead of
        // spending one of Codex's five stream reconnects on every outage retry. The first attempt
        // above still relays OpenAI's real HTTP status when the network is up.
        if (!streaming || !transportError(error)?.reconnectable || req.signal.aborted) throw error;
        idle.done();
        log.warn('upstream-offline', { path: upstreamPath });
        return pendingRelay(body, (signal) => {
          const pendingIdle = idleDeadline(signal, timeoutMs);
          return runAccount(body, signal, () => watchBody(connectUpstream(upstreamFetch, upstreamPath, headers, body, pendingIdle, signal), pendingIdle)).then(response => observeResponse(response, response => remember(body, response)));
        }, req.signal, pendingFailure, async (response) => {
          const { detail, fields } = await upstreamFailure(response);
          log.warn('upstream', { status: response.status, detail_chars: detail.length });
          return upstreamFailedEvent(response.status, `OpenAI returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`, fields);
        }, options.heartbeatMs);
      }
    } catch (error) {
      const network = transportError(error);
      if (network && !req.signal.aborted) {
        return streaming
          ? failureStream(transportFailureEvent(network))
          : Response.json({ error: { type: 'server_error', code: 'server_error', message: network.message } }, { status: 503 });
      }
      if (error instanceof BackendError) {
        return streaming
          ? failureStream(terminalEvent(error))
          : Response.json({ error: { type: 'invalid_request_error', code: error.code, message: error.message } }, { status: 400 });
      }
      if (error instanceof HistoryMiss) return invalidRequest(error.message);
      if (error instanceof UpstreamStatusError) return Response.json({ error: upstreamFailureBody(error.status, error.message, error.fields) }, { status: error.status });
      logSafe('http-failed', {
        path,
        compaction: path.includes('compact'),
        cancelled: req.signal.aborted,
        error: error instanceof Error,
        message_chars: error instanceof Error ? error.message.length : 0,
      });
      const visible = errorPrefix(error, HTTP_VISIBLE);
      if (visible) return invalidRequest(visible, CLIENT_FAULT.test(visible) ? 400 : 502);
      return streaming
        ? failureStream({ type: 'response.failed', sequence_number: 0, response: { id: randomId('resp'), status: 'failed', error: { code: 'server_error', message: INTERNAL_FAILURE } } })
        : Response.json({ error: { type: 'server_error', code: 'server_error', message: INTERNAL_FAILURE } }, { status: 500 });
    }
  }

  async function passthrough(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'POST') return invalidRequest('Unsupported method', 405);
    try {
      const idle = idleDeadline(req.signal, timeoutMs);
      const response = await watchBody(upstreamFetch(UPSTREAM_URL + url.pathname.slice(3) + url.search, {
        method: 'POST',
        headers: upstreamHeaders(req.headers),
        body: req.body,
        signal: idle.signal,
        redirect: 'error',
      }), idle);
      return relay(response);
    } catch {
      return invalidRequest('OpenAI tool request failed; retry', 503);
    }
  }

  async function handleSocketMessage(ws: ServerWebSocket<SocketData>, data: string | Buffer): Promise<void> {
    const send = (event: unknown) => {
      if (isRecord(event) && event.type === 'response.created' && isRecord(event.response) && typeof event.response.id === 'string') ws.data.responseId = event.response.id;
      const bytes = JSON.stringify(event);
      if (ws.getBufferedAmount() + Buffer.byteLength(bytes) > streamBufferBytes()) {
        const error = new SlowConsumerError();
        ws.data.abort?.abort(error); ws.data.upstream?.close(); ws.close(1013, 'client output buffer full');
        logSafe('slow-consumer', { transport: 'websocket' }); throw error;
      }
      ws.send(bytes);
    };
    // Codex steers a running turn with `response.interrupt` (InstantInterrupt): stop that turn,
    // finish it as `response.incomplete`, and acknowledge. A turn that already finished is still
    // acknowledged, since Codex may be waiting for one after reading the completion.
    const interrupted = interruptTarget(data);
    if (interrupted !== undefined) {
      const matched = ws.data.busy && interrupted === ws.data.responseId;
      log.info('interrupt', { active: ws.data.busy, matched });
      send({ type: 'response.interrupt.accepted', response_id: interrupted });
      if (matched) ws.data.interrupt?.abort();
      return;
    }
    if (ws.data.busy) {
      send({ type: 'error', status: 400, error: { type: 'invalid_request_error', code: 'invalid_request_error', message: 'A response is already in progress' } });
      return;
    }
    const controller = new AbortController();
    const interrupt = new AbortController();
    ws.data.abort = controller;
    ws.data.interrupt = interrupt;
    ws.data.responseId = undefined;
    ws.data.busy = true;
    const live = () => !controller.signal.aborted;

    try {
      if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_BODY_BYTES) throw new Error('Invalid message size');
      const message: unknown = JSON.parse(data);
      if (!isRecord(message)) throw new Error('Unsupported WebSocket command');
      if (message.type && message.type !== 'response.create') throw new Error('Unsupported WebSocket command');
      const raw = isRecord(message.response) ? message.response : message;
      const previous = typeof raw.previous_response_id === 'string' ? raw.previous_response_id : undefined;
      const body = await normalize(raw, ws.data.headers, AbortSignal.any([controller.signal, interrupt.signal]));
      log.info('request', { local: isLocalModel(body.model), warmup: body.generate === false, compaction: isCompaction(body) });

      if (options.upstreamWebSocket && !isLocalModel(body.model) && !isCompaction(body)) {
        ws.data.upstream ??= new UpstreamSession({
          enabled: true,
          socket: options.upstreamSocket,
          fallback: base,
        });
      }
      const fetchUpstream = ws.data.upstream && !isLocalModel(body.model) && !isCompaction(body)
        ? withPolicy(ws.data.upstream.transport(previous)) : upstreamFetch;

      if (body.generate === false && ws.data.upstream && !isLocalModel(body.model) && !isCompaction(body)) {
        // Preserve upstream's real warmup ID so the first turn can continue on this connection.
        await relayUpstreamStream(body, ws.data.headers, controller.signal, interrupt.signal, (event) => live() && send(event), send, fetchUpstream);
      } else if (body.generate === false) {
        if (isLocalModel(body.model)) prewarmLocal(body);
        // Codex continues from a warmup's response id, so warmups are remembered too.
        const warm = responseObject(body, EMPTY_OUTPUT);
        remember(body, warm);
        await sseEvents(streamResponse(warm), send);
      } else if (isCompaction(body)) {
        await pendingResponse(body, async signal => {
          const combined = AbortSignal.any([signal, interrupt.signal]);
          try { const result = await compact(body, ws.data.headers, combined, () => {}); combined.throwIfAborted(); return result; }
          catch (error) {
            if (!interrupt.signal.aborted || signal.aborted) throw error;
            return interruptedResponse(responseObject(body, EMPTY_OUTPUT), []);
          }
        }, controller.signal, send, response => {
          // The trigger is maintenance for this request only. An interrupted response must
          // continue from the original conversation, not re-trigger compaction forever.
          remember(body, response, item => item.type !== 'compaction_trigger');
        }, options.heartbeatMs);
      } else if (isLocalModel(body.model)) {
        await pendingResponse(body, async (signal, sink) => {
          // An interrupt ends the turn: streamed text is closed as interrupted and no tool call is exposed.
          try { return await runLocal(body, AbortSignal.any([signal, interrupt.signal]), { sink }); }
          catch (error) {
            if (!interrupt.signal.aborted || signal.aborted) throw error;
            return interruptedResponse(responseObject(body, EMPTY_OUTPUT), []);
          }
        }, controller.signal, send, response => remember(body, response), options.heartbeatMs);
      } else {
        await relayUpstreamStream(body, ws.data.headers, controller.signal, interrupt.signal, (event) => live() && send(event), send, fetchUpstream);
      }
    } catch (error) {
      const network = transportError(error);
      if (network) {
        log.warn('transport-interrupted', { cancelled: !live() });
        if (live()) send(transportFailureEvent(network));
      } else if (error instanceof BackendError) {
        if (error.logEvent) log.warn(String(error.logEvent.event ?? 'backend-refusal'), error.logEvent);
        if (live()) send(terminalEvent(error));
      } else if (error instanceof HistoryMiss) {
        // Dropping the socket makes Codex reconnect and resend the full history.
        log.warn('history-miss');
        ws.close(1011, 'history unavailable');
      } else if (error instanceof UpstreamStatusError) {
        log.warn('failed', { cancelled: !live(), category: 'upstream', status: error.status });
        if (live()) send({ type: 'error', status: error.status, error: upstreamFailureBody(error.status, error.message, error.fields) });
      } else {
        const visible = errorPrefix(error, WS_VISIBLE);
        log.warn('failed', { cancelled: !live(), category: visible ? 'request' : 'internal', error: error instanceof Error });
        if (!live()) return;
        // Router-visible refusals are terminal (400). Anything else is an internal fault: 500 so Codex retries.
        send(visible
          ? { type: 'error', status: 400, error: { type: 'invalid_request_error', code: 'invalid_request_error', message: visible } }
          : { type: 'error', status: 500, error: { type: 'server_error', code: 'server_error', message: INTERNAL_FAILURE } });
      }
    } finally {
      log.info('request-finished', { cancelled: !live() });
      ws.data.busy = false;
      ws.data.abort = undefined;
      ws.data.interrupt = undefined;
    }
  }

  /**
   * Streams a GPT turn back over the socket and records it for `previous_response_id`. The
   * upstream is HTTP or a native WebSocket adapted to SSE. An interrupt stops reading that
   * transport and finishes with completed items, discarding partial ones as native does.
   */
  async function relayUpstreamStream(
    body: ResponsesBody,
    headers: Headers,
    signal: AbortSignal,
    interrupt: AbortSignal,
    forward: (event: StreamEvent) => void,
    send: (event: unknown) => void,
    fetchUpstream: UpstreamFetch = upstreamFetch,
  ): Promise<void> {
    const { type: _type, previous_response_id: _previous, ...request } = body;
    const upstreamSignal = AbortSignal.any([signal, interrupt]);
    let idle = idleDeadline(upstreamSignal, timeoutMs);
    // An outage before OpenAI answers keeps the turn pending with progress frames (the socket is
    // already open, so nothing about the status line is lost); a real HTTP status still arrives below.
    const queued = failover?.tracked(body) ? { ...responseObject(body, EMPTY_OUTPUT), status: 'in_progress' } : undefined;
    let stop: (() => void) | undefined;
    if (queued) {
      idle.done();
      send({ type: 'response.created', response: queued });
      stop = startHeartbeat(send, queued, options.heartbeatMs);
    }
    let response: Response;
    try {
      response = await runAccount(body, upstreamSignal, () => {
        if (queued) idle = idleDeadline(upstreamSignal, timeoutMs);
        return watchBody(connectUpstream(fetchUpstream, '/responses', jsonHeaders(headers), { ...request, model: body.model, input: body.input, stream: true }, idle, upstreamSignal, () => { stop ??= startHeartbeat(send, pendingEnvelope(body), options.heartbeatMs); }), idle);
      });
    } catch (error) {
      if (!queued || !interrupt.aborted || signal.aborted) throw error;
      const stopped = interruptedResponse(queued, []);
      remember(body, stopped);
      forward({ type: 'response.incomplete', response: stopped });
      return;
    } finally { stop?.(); }
    if (!response.ok) {
      const { detail, fields } = await upstreamFailure(response);
      log.warn('upstream', { status: response.status, detail_chars: detail.length });
      // Native reads `headers` on a wrapped socket error (responses_websocket.rs) for rate-limit
      // windows, promo copy and request ids; forward the ones it parses.
      const relayed: Record<string, string> = {};
      response.headers.forEach((value, name) => { if (/^(x-codex-|x-request-id$|x-oai-request-id$|cf-ray$|x-openai-authorization-error$|x-error-json$)/i.test(name)) relayed[name] = value; });
      send({ type: 'error', status: response.status, error: upstreamFailureBody(response.status, `OpenAI returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`, fields), ...(Object.keys(relayed).length ? { headers: relayed } : {}) });
      return;
    }
    const items = new CompletedItems();
    const rememberCompletion = completionObserver(response => remember(body, response));
    const open = new Map<unknown, unknown>();
    let created: ResponseObject | undefined = queued;
    try {
      await sseEvents(response, (rawEvent) => {
        // Keep the queue's interrupt target through dispatch. Item and tool-call ids stay intact.
        const event = queued ? { ...rawEvent,
          ...(isRecord(rawEvent.response) ? { response: { ...rawEvent.response, id: queued.id } } : {}),
          ...(rawEvent.response_id !== undefined ? { response_id: queued.id } : {}),
        } : rawEvent;
        if (event.type === 'response.created' && isRecord(event.response)) created = event.response as ResponseObject;
        if (event.type === 'response.output_item.added' && isRecord(event.item)) open.set(event.item.id, event.output_index);
        if (event.type === 'response.output_item.done' && isRecord(event.item)) { items.add(event.item as OutputItem, event.output_index); open.delete(event.item.id); }
        rememberCompletion(event);
        if (!queued || event.type !== 'response.created') forward(event);
      });
    } catch (error) {
      if (!interrupt.aborted || signal.aborted || !created) throw error;
      idle.done();
      for (const [item_id, output_index] of open) forward({ type: 'response.output_item.interrupted', response_id: created.id, item_id, output_index });
      const stopped = interruptedResponse(created, items.snapshot());
      remember(body, stopped);
      forward({ type: 'response.incomplete', response: stopped });
    }
  }

  const server = Bun.serve<SocketData>({
    hostname: '127.0.0.1',
    port: options.port,
    idleTimeout: 255,
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === '/health' && req.method === 'GET') return Response.json({ status: 'ok', mode: 'mixed', version: 1 });
      if (!(await auth.accepts(req.headers))) return invalidRequest('Native ChatGPT authentication required', 401);
      if (url.pathname === '/v1/models' && req.method === 'GET') return Response.json(await Bun.file(options.catalog).json());
      if (PASSTHROUGH_PATHS.has(url.pathname)) return passthrough(req, url);
      if (!RESPONSE_PATHS.has(url.pathname)) {
        log.warn('unsupported-endpoint', { path_chars: url.pathname.length });
        return invalidRequest('Not found', 404);
      }
      if (url.pathname === '/v1/responses' && server.upgrade(req, { data: { headers: new Headers(req.headers), busy: false } })) {
        return undefined;
      }
      return handleHttp(req, url.pathname);
    },
    websocket: {
      // Bun otherwise closes full-history replays above its 16 MiB default before our handler.
      maxPayloadLength: MAX_BODY_BYTES,
      backpressureLimit: streamBufferBytes(),
      closeOnBackpressureLimit: true,
      message: handleSocketMessage,
      close(ws) {
        ws.data.abort?.abort();
        ws.data.upstream?.close();
      },
    },
  });
  const stop = server.stop.bind(server);
  server.stop = closeActiveConnections => { history.close(); usagePoller?.stop(); return stop(closeActiveConnections); };
  return server;
}
