// Claude through Anthropic's Messages API, signed in with the Claude Code login of a config directory
// (its macOS keychain item, or `.credentials.json`), refreshed here. Codex's tools become Claude tools,
// so Claude makes real tool calls, and its text streams to Codex as it is written.
import { readFileSync, renameSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { positiveInt } from '../env';
import { isRecord, sha256, type JsonRecord } from '../json';
import { logSafe } from '../log';
import { codexToolCall, functionTools, HISTORY_CALL_TYPES, HISTORY_OUTPUT_TYPES, historyCallArguments, historyToolName, keyLookup, rawInputTools, textToolCall } from '../protocol/native-tools';
import { TextToolCalls } from '../protocol/text-calls';
import { imageUrl, isImagePart, requestTools, toolDescriptors, validateControls, type ToolDescriptor } from '../protocol/prompt';
import { fitImage } from '../protocol/image-fit';
import { sseEvents } from '../protocol/stream';
import { idleDeadline, watchBody } from '../protocol/idle';
import { claudeOutputFormat } from '../protocol/output-format';
import type { ProxyOutput, ResponsesRequest, OutputSink, ToolCall, WebSearch } from '../protocol/types';
import { abortable, ProxyTransportError, sleep } from '../transport';
import { RetryBudget } from './retries';
import { Admission } from './admission';
import { claudeLimits, ClaudeUsageLimitError, ClaudeUsageLimits, rateLimitInfo } from './claude-limits';
import { AccountAuthenticationError, accountAuthRequired, BackendError, CONTEXT_OVERFLOW_TEXT, contextOverflowError, OVERLOADED_TEXT, overloadedError, retryOnce, UsageLookupError, type SubscriptionBackend } from './contract';

const MODEL_ALIASES: Readonly<Record<string, string>> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const SECONDARY_MODELS: Readonly<Record<string, string>> = { 'claude-opus-5-5': 'Opus 5.5', 'claude-fable-5-1': 'Fable 5.1', 'claude-fable-5-2': 'Fable 5.2' };
const FAST_MODELS = new Set(['claude-opus-5-5', 'claude-fable-5-2']);
const FAST_MODE_COOLDOWN_MS = 5 * 60_000;
const FAST_MODE_REFUSAL = /^fast mode (?:is |has been )?(?:not enabled|disabled|not available|unavailable|not supported|unsupported)\b/i;
/** Claude Code's public OAuth client and its request identity; subscription logins accept only these. */
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLIENT_VERSION = '2.1.322';
const BETAS = 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,effort-2025-11-24';
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
const REFRESH_LEAD_MS = 5 * 60_000;
/** Native Codex retries a 5xx four times with a doubling 200 ms backoff. */
const SERVER_RETRIES = 4;
const MAX_OUTPUT_TOKENS = 128_000;
/** Anthropic's server-side web search stands in for OpenAI's hosted web_search. The basic version calls
 * search directly, so its results stream as plain server_tool_use / web_search_tool_result blocks. */
const WEB_SEARCH_TOOL = 'web_search';
const WEB_SEARCH_MAX_USES = positiveInt('CLAUDE_WEB_SEARCH_MAX_USES', 10);

class ClaudeError extends BackendError {
  constructor(message: string, retryable = false) {
    super(message, { retryable });
    this.name = 'ClaudeError';
  }
}

/** The router has already mapped public slugs and aliases to Anthropic's model ids. */
export function resolveModel(model: string): string {
  if (!/^claude-[a-z0-9.-]+$/.test(model)) throw new ClaudeError(`Unsupported Claude model: ${model}`);
  return model;
}

/** `none` (not in the catalog): no thinking at all, low effort. For instant short replies (pingd's texting
 * front), where adaptive thinking alone cost ~2-3 s before the first token. */
const noThinking = (request: ResponsesRequest) => request.reasoning?.effort === 'none';

function resolveEffort(request: ResponsesRequest): string {
  if (noThinking(request)) return 'low';
  const effort = request.reasoning?.effort ?? 'high';
  if (!(EFFORTS as readonly string[]).includes(effort)) throw new ClaudeError(`Unsupported Claude reasoning effort: ${effort}`);
  return effort;
}

type LoginStore = { read(): Promise<JsonRecord | undefined>; write(value: JsonRecord): Promise<void> };

/** The keychain item Claude Code keeps for a config directory: a hashed suffix for any non-default one. */
function keychainStore(configDir: string | undefined): LoginStore {
  const service = configDir ? `Claude Code-credentials-${sha256(configDir).slice(0, 8)}` : 'Claude Code-credentials';
  const account = process.env.USER || userInfo().username;
  return {
    async read() {
      const child = Bun.spawn(['security', 'find-generic-password', '-s', service, '-a', account, '-w'], { stdout: 'pipe', stderr: 'ignore' });
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      try { const value: unknown = code === 0 ? JSON.parse(text) : undefined; return isRecord(value) ? value : undefined; } catch { return undefined; }
    },
    // Written as Claude Code writes it: through `security -i` with a hex value, so it never appears in argv.
    async write(value) {
      const child = Bun.spawn(['security', '-i'], { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
      child.stdin.write(`add-generic-password -U -a "${account}" -s "${service}" -X "${Buffer.from(JSON.stringify(value)).toString('hex')}"\n`);
      await child.stdin.end();
      if (await child.exited !== 0) throw new ClaudeError('Could not save the refreshed Claude login to the keychain; retry the turn', true);
    },
  };
}

function fileStore(path: string): LoginStore {
  return {
    async read() {
      try { const value: unknown = JSON.parse(readFileSync(path, 'utf8')); return isRecord(value) ? value : undefined; } catch { return undefined; }
    },
    async write(value) {
      writeFileSync(`${path}.tmp-router`, JSON.stringify(value), { mode: 0o600 });
      renameSync(`${path}.tmp-router`, path);
    },
  };
}

export type ClaudeAccountOptions = {
  /** The Claude Code config directory whose login this account uses; unset means the default profile. */
  configDir?: string;
  expectedEmail?: string;
  expectedOrg?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  /** Overrides for tests; production uses Anthropic, its token endpoint and the profile's own store. */
  apiUrl?: string;
  tokenUrl?: string;
  credentialsFile?: string;
};

/**
 * Claude's thinking for the calls it made, put back in front of those calls when the history returns,
 * so a tool loop keeps its train of thought. Anthropic accepts the history without it (another model's
 * calls, or after a restart), so a miss only costs continuity.
 */
class ThinkingReplay {
  private readonly byCall = new Map<string, JsonRecord[]>();
  remember(callId: string, blocks: JsonRecord[]): void {
    this.byCall.delete(callId);
    this.byCall.set(callId, blocks);
    while (this.byCall.size > 512) this.byCall.delete(this.byCall.keys().next().value!);
  }
  get(callId: unknown): JsonRecord[] | undefined { return typeof callId === 'string' ? this.byCall.get(callId) : undefined; }
}

const TEXT_PARTS = new Set(['input_text', 'output_text', 'text']);
const text = (value: string): JsonRecord[] => (value ? [{ type: 'text', text: value }] : []);
const toolId = (id: unknown) => String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'call';

async function imageBlock(value: JsonRecord, legacy: boolean, signal?: AbortSignal): Promise<JsonRecord[]> {
  const url = imageUrl(value, legacy) ?? '';
  const inline = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.*)$/s.exec(url);
  if (inline) {
    const fitted = await fitImage(inline[1]!, inline[2]!.replace(/\s/g, ''), undefined, undefined, signal);
    if ('omitted' in fitted) return text(fitted.omitted);
    return [{ type: 'image', source: { type: 'base64', media_type: fitted.mediaType, data: fitted.data } }];
  }
  if (url.startsWith('https://')) return [{ type: 'image', source: { type: 'url', url } }];
  return text('[image omitted: only inline PNG/JPEG/GIF/WebP or web images can be shown]');
}

/** Message or tool-output content as Claude blocks: text and images keep their kind, anything else is JSON text. */
async function blocks(value: unknown, legacy = false, signal?: AbortSignal): Promise<JsonRecord[]> {
  if (typeof value === 'string') return text(value);
  if (Array.isArray(value)) return (await Promise.all(value.map(part => blocks(part, legacy, signal)))).flat();
  if (!isRecord(value)) return value === undefined || value === null ? [] : text(JSON.stringify(value));
  if (isImagePart(value, legacy)) return imageBlock(value, legacy, signal);
  if (TEXT_PARTS.has(String(value.type)) && typeof value.text === 'string') return text(value.text);
  if (value.type === 'encrypted_content') return text('[encrypted content from a GPT agent; unreadable here]');
  return text(JSON.stringify(value));
}

type Turn = { role: 'user' | 'assistant'; content: JsonRecord[] };

/**
 * Codex's history as Claude turns. Calls and results keep their structure; a call with no result gets
 * one saying it did not finish, and a result with no call becomes text, since Anthropic requires every
 * tool_use to be answered in the next user turn and every tool_result to answer one.
 */
export async function claudeMessages(request: ResponsesRequest, keyFor: (name: string) => string, replay?: ThinkingReplay, signal?: AbortSignal): Promise<Turn[]> {
  const turns: Turn[] = [];
  const add = (role: Turn['role'], content: JsonRecord[]) => {
    if (!content.length) return;
    const last = turns.at(-1);
    if (last?.role === role) last.content.push(...content);
    else turns.push({ role, content: [...content] });
  };
  for (const item of typeof request.input === 'string' ? [{ role: 'user', content: request.input }] : request.input) {
    const type = item.type ?? 'message';
    if (type === 'additional_tools') {
      // These are protocol declarations, already exposed as native tools by requestTools.
      // Printing their Responses JSON into user text advertises conflicting bare tool names.
      continue;
    } else if (HISTORY_CALL_TYPES.has(type)) {
      let input: unknown;
      try { input = JSON.parse(historyCallArguments(item)); } catch { input = {}; }
      add('assistant', [{ type: 'tool_use', id: toolId(item.call_id), name: keyFor(historyToolName(item)), input: isRecord(input) ? input : { value: input } }]);
    } else if (HISTORY_OUTPUT_TYPES.has(type)) {
      const content = type === 'tool_search_output' ? text(JSON.stringify(item.tools ?? [])) : await blocks(item.output, type === 'computer_call_output', signal);
      add('user', [{ type: 'tool_result', tool_use_id: toolId(item.call_id), content: content.length ? content : text('(no output)') }]);
    } else if (type === 'agent_message') {
      const body = (await blocks(item.content, false, signal)).map(block => block.text ?? '').join('\n');
      add('user', text(`<agent_message author=${JSON.stringify(item.author ?? 'unknown')} recipient=${JSON.stringify(item.recipient ?? 'unknown')}>\n${body}\n</agent_message>`));
    } else if (type === 'message') {
      if (item.role === 'assistant') add('assistant', (await blocks(item.content, false, signal)).filter(block => block.type === 'text'));
      else if (item.role === 'developer' || item.role === 'system') {
        const body = (await blocks(item.content, false, signal)).map(block => block.text ?? '').join('\n');
        add('user', text(body && `<${item.role}>\n${body}\n</${item.role}>`));
      } else add('user', await blocks(item.content, false, signal));
    } else if (type !== 'reasoning' && !item.encrypted_content) {
      // Reasoning and other encrypted items belong to another provider; anything else readable stays as text.
      add('user', text(JSON.stringify(item)));
    }
  }

  // Every call is answered in the turn right after it.
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index]!;
    if (turn.role !== 'assistant') continue;
    const calls = turn.content.filter(block => block.type === 'tool_use').map(block => block.id);
    if (!calls.length) continue;
    if (turns[index + 1]?.role !== 'user') turns.splice(index + 1, 0, { role: 'user', content: [] });
    const next = turns[index + 1]!;
    const answered = new Set(next.content.filter(block => block.type === 'tool_result').map(block => block.tool_use_id));
    for (const id of calls) if (!answered.has(id)) next.content.push({ type: 'tool_result', tool_use_id: id, content: text('(no result: this call did not finish)') });
    const thinking = calls.map(id => replay?.get(id)).find(Boolean);
    if (thinking) turn.content.unshift(...thinking);
  }
  // Results lead their turn, answer only the previous turn's calls, and answer each call once.
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index]!;
    if (turn.role !== 'user') continue;
    const previous = turns[index - 1];
    const open = new Set(previous?.role === 'assistant' ? previous.content.filter(block => block.type === 'tool_use').map(block => block.id) : []);
    const results: JsonRecord[] = [], rest: JsonRecord[] = [];
    for (const block of turn.content) {
      if (block.type !== 'tool_result') rest.push(block);
      else if (open.delete(block.tool_use_id)) results.push(block);
      else rest.push(...text(`<tool_result call_id=${JSON.stringify(block.tool_use_id)}>`), ...(block.content as JsonRecord[]), ...text('</tool_result>'));
    }
    turn.content = [...results, ...rest];
  }
  if (turns[0]?.role === 'assistant') turns.unshift({ role: 'user', content: text('(earlier conversation)') });
  if (!turns.length || turns.at(-1)!.role === 'assistant') turns.push({ role: 'user', content: text('Continue.') });
  return turns;
}

function toolChoice(choice: unknown, keyFor: (name: string) => string): JsonRecord | undefined {
  if (choice === 'required') return { type: 'any' };
  if (choice === 'none') return { type: 'none' };
  if (isRecord(choice) && typeof choice.name === 'string') return { type: 'tool', name: keyFor(choice.namespace ? `${String(choice.namespace)}.${choice.name}` : choice.name) };
  return undefined;
}

const cached = (block: JsonRecord | undefined) => { if (block && block.type !== 'thinking' && block.type !== 'redacted_thinking') block.cache_control = { type: 'ephemeral' }; };

async function claudeRequest(request: ResponsesRequest, replay?: ThinkingReplay, signal?: AbortSignal): Promise<{ body: JsonRecord; byKey: Map<string, ToolDescriptor> }> {
  const { definitions, byKey } = functionTools(toolDescriptors(requestTools(request)));
  const keyFor = keyLookup(byKey);
  const tools: JsonRecord[] = Object.entries(definitions).map(([name, tool]) => ({ name, description: tool.description, input_schema: tool.inputSchema }));
  const webSearch = request.web_search && !Object.hasOwn(definitions, WEB_SEARCH_TOOL) ? request.web_search : undefined;
  if (webSearch) tools.push({ type: 'web_search_20250305', name: WEB_SEARCH_TOOL, max_uses: WEB_SEARCH_MAX_USES });
  const raw = rawInputTools(byKey);
  const note = `You are running inside a Codex agent loop. The provided tools are Codex's tools: Codex executes each call on the user's machine and returns its result. Call them directly.${raw.length ? ` ${raw.join(', ')} ${raw.length === 1 ? 'takes' : 'take'} the whole raw input as the string field "input".` : ''} Tags such as <tool_result> or <assistant_tool_call> in the conversation are only a transcript of earlier turns; never write them in a reply, make a real tool call instead.`;
  const system: JsonRecord[] = [{ type: 'text', text: IDENTITY }, { type: 'text', text: request.instructions ? `${note}\n\n${request.instructions}` : note }];
  const messages = await claudeMessages(request, keyFor, replay, signal);
  // Cache breakpoints at the end of the tools, the system prompt and the newest turn: each turn reads the
  // conversation the previous one wrote.
  cached(tools.at(-1)); cached(system.at(-1)); cached(messages.at(-1)?.content.at(-1));
  // Current Claude models refuse a forced tool_choice, so a forced search is an instruction, checked after the turn.
  if (webSearch === 'forced') system.push({ type: 'text', text: 'Before answering, search the web with the web_search tool and base the answer on the pages it returns.' });
  let choice = tools.length ? toolChoice(request.tool_choice, keyFor) : undefined;
  if (tools.length && request.parallel_tool_calls === false && choice?.type !== 'none') choice = { ...(choice ?? { type: 'auto' }), disable_parallel_tool_use: true };
  return {
    byKey,
    body: {
      model: resolveModel(request.model),
      max_tokens: request.max_output_tokens ?? MAX_OUTPUT_TOKENS,
      stream: true,
      system,
      messages,
      ...(tools.length ? { tools } : {}),
      ...(choice ? { tool_choice: choice } : {}),
      // Anthropic refuses thinking when the tool choice forces a call. Its thinking text stays omitted (the
      // default): asking for a summary delayed the first answer text by about 0.8 s and arrived with it.
      ...(choice?.type === 'any' || choice?.type === 'tool' || noThinking(request) ? {} : { thinking: { type: 'adaptive', ...(request.model === 'claude-fable-5-2' ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } } : {}) } }),
      output_config: { effort: resolveEffort(request), ...(claudeOutputFormat(request) ? { format: claudeOutputFormat(request) } : {}) },
    },
  };
}

/** The searches Anthropic ran server-side, with the pages each returned, from the streamed content blocks. */
export function claudeWebSearches(content: readonly (JsonRecord | undefined)[]): WebSearch[] {
  const searches = new Map<unknown, WebSearch>();
  for (const block of content) {
    if (block?.type !== 'server_tool_use' || block.name !== WEB_SEARCH_TOOL) continue;
    let input: unknown = block.input;
    if (typeof block.partial === 'string' && block.partial) { try { input = JSON.parse(block.partial); } catch { input = undefined; } }
    searches.set(block.id, { query: isRecord(input) && typeof input.query === 'string' ? input.query : '', sources: [] });
  }
  for (const block of content) {
    if (block?.type !== 'web_search_tool_result' || !Array.isArray(block.content)) continue;
    const search = searches.get(block.tool_use_id);
    if (!search) continue;
    for (const result of block.content.filter(isRecord))
      if (result.type === 'web_search_result' && typeof result.url === 'string')
        search.sources.push({ url: result.url, ...(typeof result.title === 'string' ? { title: result.title } : {}) });
  }
  return [...searches.values()];
}

const signedOut = (configDir: string | undefined) =>
  accountAuthRequired(`Claude account is not logged in for this configuration, or its credential store is inaccessible; sign in again with \`${configDir ? `CLAUDE_CONFIG_DIR=${JSON.stringify(configDir)} ` : ''}claude auth login\``);

/** Anthropic's own error text, short; it never contains the request. */
async function errorDetail(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  const error = isRecord(body) && isRecord(body.error) ? body.error : body;
  return (isRecord(error) && typeof error.message === 'string' ? error.message : '').replace(/\s+/g, ' ').slice(0, 300);
}

/** Each login owns its token, identity check, thinking replay, quota snapshot and usage sink. */
export class ClaudeAccount {
  private readonly admission = new Admission('Claude', positiveInt('CLAUDE_MAX_ACTIVE', 8), positiveInt('PROVIDER_MAX_QUEUED', 64));
  rateLimitSink?: (info: unknown) => void;
  readonly options: Readonly<ClaudeAccountOptions>;
  private readonly store: LoginStore;
  private readonly replay = new ThinkingReplay();
  /** The login as last read or refreshed; re-read only when it is expiring or refused (16 ms per keychain read). */
  private cached?: { all: JsonRecord; oauth: JsonRecord };
  private refreshing?: Promise<string>;
  private verified?: { token: string; check: Promise<void> };
  private readonly fastUnavailableUntil = new Map<string, number>();

  constructor(options: ClaudeAccountOptions = {}, readonly limits = new ClaudeUsageLimits()) {
    if (options.reasoningEffort !== undefined && !(EFFORTS as readonly string[]).includes(options.reasoningEffort))
      throw new Error('Claude reasoning effort must be low, medium, high, xhigh, or max');
    this.options = Object.freeze({ ...options });
    const configDir = options.configDir;
    this.store = options.credentialsFile ? fileStore(options.credentialsFile)
      : process.platform === 'darwin' ? keychainStore(configDir)
      : fileStore(join(configDir ?? join(homedir(), '.claude'), '.credentials.json'));
  }
  onRateLimit(sink: (info: unknown) => void): void { this.rateLimitSink = sink; }
  private get api(): string { return this.options.apiUrl ?? 'https://api.anthropic.com'; }

  private headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': BETAS,
      'user-agent': `claude-cli/${CLIENT_VERSION} (external, sdk-cli)`, 'x-app': 'cli', ...extra,
    };
  }

  private async login(fresh = false): Promise<{ all: JsonRecord; oauth: JsonRecord }> {
    if (this.cached && !fresh) return this.cached;
    const all = await this.store.read();
    const oauth = all && isRecord(all.claudeAiOauth) ? all.claudeAiOauth : undefined;
    if (!all || !oauth || typeof oauth.accessToken !== 'string' || typeof oauth.refreshToken !== 'string') throw signedOut(this.options.configDir);
    this.cached = { all, oauth };
    return this.cached;
  }

  /**
   * A token valid for at least the refresh lead. Refreshing rotates the refresh token, so this router is
   * the only thing that refreshes the profile's login: concurrent turns share one refresh, written back
   * where Claude Code keeps it. `stale` forces a refresh unless the stored token was already replaced
   * (a new sign-in), which is why an expiring or refused token re-reads the store first.
   */
  private async token(signal?: AbortSignal, stale?: string): Promise<string> {
    const usable = (oauth: JsonRecord) => oauth.accessToken !== stale && typeof oauth.expiresAt === 'number' && oauth.expiresAt - Date.now() > REFRESH_LEAD_MS;
    let { oauth } = await this.login();
    if (!usable(oauth)) ({ oauth } = await this.login(true));
    const token = oauth.accessToken as string;
    if (usable(oauth)) return token;
    // Shared and not tied to one turn's signal: a cancelled turn must not abandon a rotation mid-flight.
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined; });
    return abortable(this.refreshing, signal);
  }

  private async refresh(): Promise<string> {
    const started = performance.now();
    const { all, oauth } = await this.login(true);
    const response = await fetch(this.options.tokenUrl ?? 'https://platform.claude.com/v1/oauth/token', {
      method: 'POST', signal: AbortSignal.timeout(30_000), headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: oauth.refreshToken, client_id: CLIENT_ID }),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok || !isRecord(body) || typeof body.access_token !== 'string') {
      logSafe('claude-refresh-failed', { status: response.status, error: isRecord(body) ? String(body.error ?? '') : '' });
      if (response.status >= 500) throw new ClaudeError(`Claude login refresh failed (HTTP ${response.status}); retry the turn`, true);
      throw signedOut(this.options.configDir);
    }
    oauth.accessToken = body.access_token;
    if (typeof body.refresh_token === 'string') oauth.refreshToken = body.refresh_token;
    oauth.expiresAt = Date.now() + (typeof body.expires_in === 'number' ? body.expires_in : 3600) * 1000;
    await this.store.write(all);
    logSafe('claude-login-refreshed', { ms: Math.round(performance.now() - started), expires_in: typeof body.expires_in === 'number' ? body.expires_in : 0 });
    return body.access_token;
  }

  /** Confirms once per token that the login is the pinned account and organization. */
  private verify(token: string): Promise<void> {
    const { expectedEmail, expectedOrg } = this.options;
    if (!expectedEmail && !expectedOrg) return Promise.resolve();
    if (this.verified?.token === token) return this.verified.check;
    const check = (async () => {
      const response = await fetch(`${this.api}/api/oauth/profile`, { headers: this.headers(token), signal: AbortSignal.timeout(30_000) });
      if (response.status === 401) throw signedOut(this.options.configDir);
      if (!response.ok) throw new ClaudeError(`Claude identity check failed (HTTP ${response.status}); retry the turn`, true);
      const profile: unknown = await response.json().catch(() => undefined);
      const email = isRecord(profile) && isRecord(profile.account) ? profile.account.email : undefined;
      const org = isRecord(profile) && isRecord(profile.organization) ? profile.organization.uuid : undefined;
      if ((expectedEmail && email !== expectedEmail) || (expectedOrg && org !== expectedOrg)) {
        logSafe('claude-identity-mismatch', { email_match: !expectedEmail || email === expectedEmail, org_match: !expectedOrg || org === expectedOrg });
        throw new AccountAuthenticationError('Claude account identity does not match its configured login', false);
      }
    })();
    this.verified = { token, check };
    check.catch(() => { if (this.verified?.check === check) this.verified = undefined; });
    return check;
  }

  /** A verified token. A token the profile endpoint rejects is refreshed once. */
  private async authorize(signal?: AbortSignal, stale?: string): Promise<string> {
    let token = await this.token(signal, stale);
    try { await abortable(this.verify(token), signal); }
    catch (error) {
      if (stale || !(error instanceof AccountAuthenticationError) || !error.refreshable || signal?.aborted) throw error;
      token = await this.token(signal, token);
      await abortable(this.verify(token), signal);
    }
    return token;
  }

  /** Usage polling shares inference's refresh flight and identity pins; never rotate a second copy. */
  async readUsage(): Promise<unknown> {
    let token = await this.authorize();
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${this.api}/api/oauth/usage`, { headers: this.headers(token), signal: AbortSignal.timeout(15_000) });
      if (response.ok) return response.json();
      await response.body?.cancel();
      if (response.status === 401 && attempt === 0) { token = await this.authorize(undefined, token); continue; }
      if (response.status === 401) throw signedOut(this.options.configDir);
      throw new UsageLookupError(response.status, response.headers.get('retry-after'));
    }
  }

  /** When the usage endpoint is rate limited, a one-token request still returns the unified limit
   * headers; tracking them refreshes this account's snapshot so routing is not frozen on stale data. */
  async probeLimits(): Promise<boolean> {
    const token = await this.authorize();
    const response = await fetch(`${this.api}/v1/messages?beta=true`, { method: 'POST', headers: this.headers(token, { 'content-type': 'application/json' }),
      body: JSON.stringify({ model: MODEL_ALIASES.haiku, max_tokens: 1, system: [{ type: 'text', text: IDENTITY }], messages: [{ role: 'user', content: '.' }] }), signal: AbortSignal.timeout(15_000) });
    this.track(response.headers);
    await response.body?.cancel();
    return rateLimitInfo(response.headers) !== undefined;
  }

  /** A chat opening refreshes and verifies the login ahead of its first turn. Never throws. */
  prewarm(): void { void this.authorize().catch(() => {}); }

  private track(headers: Headers): void {
    const info = rateLimitInfo(headers);
    if (!info) return;
    this.limits.update(info);
    try { this.rateLimitSink?.(info); } catch {}
  }

  /** Opens the stream. Nothing has reached Codex yet, so each retry here is safe. */
  private async open(model: string, body: JsonRecord, signal: AbortSignal, budget: RetryBudget): Promise<Response> {
    let token = await this.authorize(signal);
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      budget.take();
      const response = await fetch(`${this.api}/v1/messages?beta=true`, { method: 'POST', headers: this.headers(token, { 'content-type': 'application/json', accept: 'text/event-stream', ...(model === 'claude-fable-5-2' ? { 'anthropic-beta': `${BETAS},thinking-binding-controls-2026-08-01` } : {}) }), body: JSON.stringify(body), signal });
      this.track(response.headers);
      if (response.ok) return response;
      const detail = await errorDetail(response);
      logSafe('claude-http-refused', { status: response.status, attempt });
      if (body.speed === 'fast' && (response.status === 400 || response.status === 403) && FAST_MODE_REFUSAL.test(detail)) {
        // Speed is optional. Keep this account, model, prompt and tools; only retry before exposure.
        this.fastUnavailableUntil.set(model, Date.now() + FAST_MODE_COOLDOWN_MS);
        delete body.speed;
        logSafe('claude-fast-fallback', { model, status: response.status, cooldown_ms: FAST_MODE_COOLDOWN_MS });
        if (budget.remaining) continue;
      }
      if (response.status === 401 && !refreshed) { refreshed = true; token = await this.authorize(signal, token); continue; }
      if (response.status === 429) throw this.limits.blocked(model) ?? new ClaudeUsageLimitError();
      if (CONTEXT_OVERFLOW_TEXT.test(detail)) throw contextOverflowError('Claude');
      if (response.status >= 500 && attempt < SERVER_RETRIES && budget.remaining) { await sleep(budget.delay(response.headers), signal); continue; }
      if (response.status === 529 || OVERLOADED_TEXT.test(detail)) throw overloadedError('Claude');
      if (response.status === 401 || response.status === 403) throw signedOut(this.options.configDir);
      // This request already spent its online budget; keep native Codex from multiplying it.
      if (response.status >= 500) throw new BackendError('Claude remained unavailable after its retry budget; try again later', { code: 'server_is_overloaded' });
      throw new ClaudeError(`Claude request refused (HTTP ${response.status}${detail ? `: ${detail}` : ''})`);
    }
  }

  async run(request: ResponsesRequest, signal?: AbortSignal, sink?: OutputSink): Promise<ProxyOutput> {
    validateControls(request);
    claudeOutputFormat(request);
    const release = await this.admission.acquire(signal, Array.isArray(request.input) && request.input.at(-1)?.type?.endsWith('_output') ? 1 : 0);
    const budget = new RetryBudget('Claude');
    try { return await retryOnce('Claude', signal, () => this.once(request, signal, sink, budget), sink); } finally { release(); }
  }

  private async once(request: ResponsesRequest, signal: AbortSignal | undefined, sink: OutputSink | undefined, budget: RetryBudget): Promise<ProxyOutput> {
    signal?.throwIfAborted();
    this.limits.assertAvailable(request.model);
    const started = performance.now();
    const effective = this.options.reasoningEffort && !noThinking(request) ? { ...request, reasoning: { ...request.reasoning, effort: this.options.reasoningEffort } } : request;
    const { body, byKey } = await claudeRequest(effective, this.replay, signal);
    const model = String(body.model);
    if (this.options.fastMode && FAST_MODELS.has(model) && Date.now() >= (this.fastUnavailableUntil.get(model) ?? 0)) body.speed = 'fast';
    // Bound silence, like native Codex's stream idle timeout; every chunk restarts the window.
    const idle = idleDeadline(signal ?? new AbortController().signal, positiveInt('CLAUDE_TIMEOUT_MS', 300_000), 'Claude stream idle');
    const content: JsonRecord[] = [];
    const usage: JsonRecord = {};
    let stop = '', ended = false, firstTextMs: number | undefined, firstUsefulMs: number | undefined, failure: JsonRecord | undefined;
    // Text reaches Codex through this filter, which turns a call written as a transcript tag into a real one.
    let textOut = '', textIndex = -1;
    const recovered: { index: number; call: ToolCall }[] = [];
    const textCalls = new TextToolCalls(delta => { textOut += delta; sink?.text(delta); }, (name, raw) => {
      const call = textToolCall(byKey, name, raw);
      if (!call) return false;
      recovered.push({ index: textIndex, call });
      firstUsefulMs ??= performance.now() - started;
      sink?.call?.(call);
      return true;
    });
    try {
      const response = await this.open(model, body, idle.signal, budget);
      if (!response.body) throw new ProxyTransportError();
      const watched = watchBody(response, idle);
      await sseEvents(watched, event => {
        const block = typeof event.index === 'number' ? content[event.index] : undefined;
        const delta = isRecord(event.delta) ? event.delta : {};
        if (event.type === 'message_start' && isRecord(event.message) && isRecord(event.message.usage)) Object.assign(usage, event.message.usage);
        else if (event.type === 'content_block_start' && typeof event.index === 'number' && isRecord(event.content_block)) content[event.index] = { ...event.content_block, partial: '' };
        else if (event.type === 'content_block_delta' && block) {
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            firstTextMs ??= performance.now() - started; firstUsefulMs ??= performance.now() - started;
            block.text = String(block.text ?? '') + delta.text;
            textIndex = Number(event.index);
            textCalls.push(delta.text);
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') block.partial += delta.partial_json;
          else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            block.thinking = String(block.thinking ?? '') + delta.thinking;
            sink?.reasoning?.(delta.thinking);
          } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') block.signature = delta.signature;
        } else if (event.type === 'content_block_stop' && block) {
          block.done = true;
          if (block.type === 'text') textCalls.flush();
          // A finished call goes to Codex now, so it starts running while Claude writes the next one.
          if (block.type === 'tool_use' && typeof block.name === 'string') {
            block.call = codexToolCall(byKey, block.name, String(block.partial || '{}'), typeof block.id === 'string' ? block.id : undefined);
            firstUsefulMs ??= performance.now() - started;
            sink?.call?.(block.call as ToolCall);
          }
        } else if (event.type === 'message_delta') {
          if (isRecord(event.delta) && typeof event.delta.stop_reason === 'string') stop = event.delta.stop_reason;
          if (isRecord(event.usage)) Object.assign(usage, event.usage);
        } else if (event.type === 'message_stop') ended = true;
        else if (event.type === 'error') failure = isRecord(event.error) ? event.error : {};
      }, new Set(['message_stop', 'error']));
    } finally { idle.done(); }
    if (failure) {
      const detail = String(failure.message ?? failure.type ?? '').slice(0, 300);
      if (failure.type === 'authentication_error') throw signedOut(this.options.configDir);
      if (CONTEXT_OVERFLOW_TEXT.test(detail)) throw contextOverflowError('Claude');
      if (failure.type === 'overloaded_error' && sink?.started) throw overloadedError('Claude');
      // A provider failure after the stream opened: one fresh attempt is safe while nothing reached Codex.
      throw new ClaudeError(`Claude stream failed${detail ? `: ${detail}` : ''}`, true);
    }
    if (!ended) throw new ProxyTransportError();
    textCalls.flush();

    const toolCalls: ToolCall[] = [];
    const thinking: JsonRecord[] = [];
    const webSearches = claudeWebSearches(content);
    if (request.web_search === 'forced' && !webSearches.length && stop !== 'max_tokens' && stop !== 'model_context_window_exceeded')
      throw new ClaudeError('Claude answered without the web search this request requires');
    for (const [index, block] of content.entries()) {
      if (!block) continue;
      if (block.type === 'text') toolCalls.push(...recovered.filter(entry => entry.index === index).map(entry => entry.call));
      else if (block.type === 'thinking') thinking.push({ type: 'thinking', thinking: block.thinking ?? '', signature: block.signature ?? '' });
      else if (block.type === 'redacted_thinking') thinking.push({ type: 'redacted_thinking', data: block.data });
      else if (block.type === 'tool_use' && typeof block.name === 'string') {
        // A call cut off by the output limit is not runnable.
        if (!block.done) { if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') continue; throw new ClaudeError('Claude stream ended in the middle of a tool call; that call was not run', true); }
        toolCalls.push(block.call as ToolCall);
      }
    }
    // History cannot carry the provider's search blocks back, and thinking replays only with the blocks it preceded.
    if (thinking.length && toolCalls[0]?.callId && !webSearches.length) this.replay.remember(toolCalls[0].callId, thinking);
    const count = (key: string) => (typeof usage[key] === 'number' ? usage[key] as number : 0);
    // The prompt the model held is uncached input plus cache writes and reads; Codex compacts on this number.
    const inputTokens = count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
    const outputTokens = count('output_tokens');
    logSafe('claude-turn', { model: String(body.model), ...(webSearches.length ? { web_searches: webSearches.length } : {}), speed: typeof usage.speed === 'string' ? usage.speed : 'unknown', ms: Math.round(performance.now() - started), first_text_ms: firstTextMs === undefined ? null : Math.round(firstTextMs), first_useful_ms: firstUsefulMs === undefined ? null : Math.round(firstUsefulMs), calls: toolCalls.length, input_tokens: inputTokens, cached_tokens: count('cache_read_input_tokens'), stop });
    const status: Pick<ProxyOutput, 'status' | 'incompleteReason' | 'error'> = stop === 'model_context_window_exceeded'
      ? { status: 'failed', error: { code: 'context_length_exceeded', message: 'Claude reached its context window; compact the conversation to continue.' } }
      : stop === 'max_tokens' || stop === 'refusal' ? { status: 'incomplete', incompleteReason: stop === 'refusal' ? 'content_filter' : 'max_output_tokens' } : {};
    return { text: textOut, toolCalls, ...status, ...(webSearches.length ? { webSearches } : {}), finishReason: stop, usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cachedTokens: count('cache_read_input_tokens'), ...(typeof usage.reasoning_tokens === 'number' ? { reasoningTokens: count('reasoning_tokens') } : {}) } };
  }


}

export const primaryClaudeAccount = new ClaudeAccount({ configDir: process.env.CLAUDE_CONFIG_DIR, expectedEmail: process.env.CLAUDE_EXPECTED_EMAIL, expectedOrg: process.env.CLAUDE_EXPECTED_ORG }, claudeLimits);
export function onClaudeRateLimit(sink: (info: unknown) => void): void { primaryClaudeAccount.onRateLimit(sink); }

const CLAUDE_HOSTED_TOOLS: ReadonlySet<string> = new Set([WEB_SEARCH_TOOL]);

const claudeModel = (slug: string, displayName: string) => ({
  slug,
  displayName,
  description: `${displayName} through your signed-in Claude account`,
  efforts: EFFORTS,
  defaultEffort: 'high',
  inputModalities: ['text', 'image'] as const,
  contextWindow: 1_000_000,
});

export const claudeBackend: SubscriptionBackend = {
  name: 'Claude',
  models: { 'claude-opus-5-5': 'claude-opus-5-5', 'claude-fable-5-1': 'claude-fable-5-1', ...MODEL_ALIASES },
  reservedPrefix: 'claude-',
  hostedTools: CLAUDE_HOSTED_TOOLS,
  catalog: [claudeModel('claude-opus-5-5', 'Opus 5.5'), claudeModel('claude-fable-5-1', 'Fable 5.1')],
  assertAvailable: (model) => claudeLimits.assertAvailable(model),
  assertRequestControls: request => { claudeOutputFormat(request); },
  run: (request, signal, sink) => primaryClaudeAccount.run(request, signal, sink),
  prewarm: () => primaryClaudeAccount.prewarm(),
};

export type SecondaryClaudeOptions = ClaudeAccountOptions & { configDir: string; prefix: string; label: string; models?: readonly string[] };

/** Opt-in second subscription, with native model ids behind distinct public slugs. */
export function createClaudeAccountBackend(options: SecondaryClaudeOptions) {
  if (!/^[a-z][a-z0-9-]*$/.test(options.prefix) || ['gpt', 'grok', 'claude'].includes(options.prefix) || /^(gpt|grok)-/.test(options.prefix))
    throw new Error('CLAUDE_ACCOUNT_MODEL_PREFIX must be a distinct lowercase namespace');
  if (!isAbsolute(options.configDir)) throw new Error('CLAUDE_ACCOUNT_CONFIG_DIR must be an absolute path');
  const canonical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
  const primary = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  if (canonical(options.configDir) === canonical(primary)) throw new Error('CLAUDE_ACCOUNT_CONFIG_DIR must differ from the primary Claude profile');
  const account = new ClaudeAccount(options);
  const selected = [...new Set(options.models ?? ['claude-opus-5-5', 'claude-fable-5-1'])];
  if (!selected.length || selected.some(model => !Object.hasOwn(SECONDARY_MODELS, model)))
    throw new Error('CLAUDE_ACCOUNT_MODELS must contain supported native Claude model slugs');
  const models = Object.fromEntries(selected.map(model => [`${options.prefix}-${model}`, model]));
  const backend: SubscriptionBackend = {
    name: `Claude (${options.label})`, models, reservedPrefix: `${options.prefix}-claude-`, hostedTools: CLAUDE_HOSTED_TOOLS,
    catalog: selected.map(model => ({
      ...claudeModel(`${options.prefix}-${model}`, `${SECONDARY_MODELS[model]} (${options.label})`),
      ...(options.reasoningEffort ? { efforts: [options.reasoningEffort], defaultEffort: options.reasoningEffort } : {}),
    })),
    assertAvailable: model => account.limits.assertAvailable(model),
    assertRequestControls: request => { claudeOutputFormat(request); },
    run: (request, signal, sink) => account.run(request, signal, sink),
    prewarm: () => account.prewarm(),
  };
  return { account, backend, prefix: options.prefix };
}

export function configuredClaudeAccount(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (!env.CLAUDE_ACCOUNT_CONFIG_DIR) return undefined;
  if (env.CLAUDE_ACCOUNT_SPEED_POLICY !== undefined && !['client', 'fastest'].includes(env.CLAUDE_ACCOUNT_SPEED_POLICY))
    throw new Error('CLAUDE_ACCOUNT_SPEED_POLICY must be client or fastest');
  return createClaudeAccountBackend({
    configDir: env.CLAUDE_ACCOUNT_CONFIG_DIR, prefix: env.CLAUDE_ACCOUNT_MODEL_PREFIX || 'secondary',
    label: env.CLAUDE_ACCOUNT_LABEL || 'Secondary', expectedEmail: env.CLAUDE_ACCOUNT_EXPECTED_EMAIL,
    expectedOrg: env.CLAUDE_ACCOUNT_EXPECTED_ORG,
    reasoningEffort: env.CLAUDE_ACCOUNT_REASONING_EFFORT,
    fastMode: env.CLAUDE_ACCOUNT_SPEED_POLICY === 'fastest',
    models: env.CLAUDE_ACCOUNT_MODELS?.split(',').map(model => model.trim()).filter(Boolean),
  });
}

/** Additional organizations use independent logins even when their email addresses match. */
export function configuredAdditionalClaudeAccounts(env: Readonly<Record<string, string | undefined>> = process.env) {
  const parsed: unknown = JSON.parse(env.ADDITIONAL_CLAUDE_ACCOUNTS || '[]');
  if (!Array.isArray(parsed)) throw new Error('ADDITIONAL_CLAUDE_ACCOUNTS must be an array');
  const canonical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
  const profiles = new Set([canonical(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'))]);
  const prefixes = new Set<string>();
  if (env.CLAUDE_ACCOUNT_CONFIG_DIR) {
    profiles.add(canonical(env.CLAUDE_ACCOUNT_CONFIG_DIR));
    prefixes.add(env.CLAUDE_ACCOUNT_MODEL_PREFIX || 'secondary');
  }
  return parsed.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.configDir !== 'string' || !entry.configDir || typeof entry.prefix !== 'string' || typeof entry.label !== 'string' || !entry.label.trim())
      throw new Error('Additional Claude accounts require configDir, prefix and label');
    if (!isAbsolute(entry.configDir)) throw new Error('Additional Claude configDir must be an absolute path');
    const profile = canonical(entry.configDir);
    if (profiles.has(profile) || prefixes.has(entry.prefix)) throw new Error('Claude accounts require distinct profiles and prefixes');
    for (const key of ['expectedEmail', 'expectedOrg', 'reasoningEffort'] as const) {
      if (entry[key] !== undefined && (typeof entry[key] !== 'string' || !entry[key])) throw new Error(`Invalid additional Claude account ${key}`);
    }
    if (entry.fastMode !== undefined && typeof entry.fastMode !== 'boolean') throw new Error('Invalid additional Claude fastMode policy');
    const models = entry.models;
    if (models !== undefined && (!Array.isArray(models) || !models.length || models.some(model => typeof model !== 'string')))
      throw new Error('Additional Claude models must contain supported native Claude model slugs');
    const configured = createClaudeAccountBackend({
      configDir: entry.configDir, prefix: entry.prefix, label: entry.label,
      expectedEmail: typeof entry.expectedEmail === 'string' ? entry.expectedEmail : undefined,
      expectedOrg: typeof entry.expectedOrg === 'string' ? entry.expectedOrg : undefined,
      reasoningEffort: typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort : undefined,
      fastMode: entry.fastMode === true,
      models: Array.isArray(models) ? models as string[] : undefined,
    });
    profiles.add(profile); prefixes.add(entry.prefix);
    return configured;
  });
}
