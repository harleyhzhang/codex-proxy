// Bounded account retries before output: auto routes may change accounts, explicit slugs never do.
import { AccountAuthenticationError, accountAuthRequired, BackendError } from '../backends/contract';
import { ClaudeUsageLimitError } from '../backends/claude-limits';
import { isLocalModel } from '../backends/registry';
import { logSafe } from '../log';
import { abortable } from '../transport';
import type { ResponsesBody } from '../protocol/types';
import type { Eligibility, SmartRouter } from './smart-route';
import { upstreamFailure, UpstreamStatusError } from './upstream';

const QUOTA_CODES = new Set(['usage_limit_reached', 'insufficient_quota']);
const quotaFields = (fields: { type?: string | number; code?: string | number }) => QUOTA_CODES.has(String(fields.type)) || QUOTA_CODES.has(String(fields.code));

export type AutoRouting = { router: SmartRouter; authFailed: (usage: string) => void; refreshUsage?: () => Promise<void> };
type Context = { auto: string; conversation?: string; attempted: Set<string>; eligible?: Eligibility };

function isAccountAuthFailure(error: unknown): boolean {
  return error instanceof AccountAuthenticationError || error instanceof UpstreamStatusError && error.status === 401;
}

export class AutoFailover {
  private contexts = new WeakMap<ResponsesBody, Context>();
  private queues = new Map<string, Promise<void>>();
  /** Without verified included room, paid usage on spent work accounts and last-observed usage on
   * accounts whose telemetry is stale (e.g. the usage endpoint is 429ing) serve the request at once:
   * on work accounts overage is acceptable, waiting or failing is not (Harley, Dec 3-4). */
  constructor(private routing: AutoRouting, private admissionTimeoutMs = 150_000, private overflowAfterMs = 0) {}

  private async bounded<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new BackendError(
      'Automatic account selection timed out waiting for fresh usage or available allowance. Retry shortly, or select an account explicitly.',
    )), this.admissionTimeoutMs);
    const live = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try { return await abortable(work(live), live); }
    catch (error) {
      if (controller.signal.aborted && !signal?.aborted) logSafe('smart-route-admission-timeout', { waited_ms: this.admissionTimeoutMs });
      throw error;
    } finally { clearTimeout(timer); }
  }

  /** Reservations and unavailable usage telemetry are backpressure, not exhausted subscriptions. */
  async select(auto: string, conversation?: string, signal?: AbortSignal, eligible?: Eligibility) {
    return this.bounded(signal, live => this.selectAvailable(auto, conversation, live, eligible));
  }

  private async selectAvailable(auto: string, conversation?: string, signal?: AbortSignal, eligible?: Eligibility) {
    let refreshed = false;
    let waitingForUsage = false;
    const started = Date.now();
    for (;;) {
      signal?.throwIfAborted();
      const overflow = Date.now() - started >= this.overflowAfterMs;
      const selected = this.routing.router.resolve(auto, conversation, overflow, false, eligible);
      const picked = (r: typeof selected) => r.scores.find(s => s.slug === r.slug && s.usable);
      if (picked(selected)?.tier === 'work') {
        if (waitingForUsage) logSafe('smart-route-usage-recovered', { auto });
        if (overflow && selected.scores.some(s => s.paid && s.usable)) logSafe('smart-route-overflow', { auto, slug: selected.slug, waited_ms: Date.now() - started });
        return { ...selected, overflow, lenient: false };
      }
      // Work telemetry still stale: dispatch on its last observed usage (overage on work is fine)
      // before falling back to personal. A provider refusal still fails over.
      if (overflow) {
        const assumed = this.routing.router.resolve(auto, conversation, overflow, true, eligible);
        if (picked(assumed)?.tier === 'work') {
          logSafe('smart-route-stale-dispatch', { auto, slug: assumed.slug, waited_ms: Date.now() - started, reasons: selected.scores.map(s => `${s.slug}:${s.reason}`).join(' ') });
          return { ...assumed, overflow, lenient: true };
        }
      }
      if (picked(selected)) {
        logSafe(picked(selected)?.tier === 'pooled' ? 'smart-route-pooled-fallback' : 'smart-route-personal-fallback', { auto, slug: selected.slug, reasons: selected.scores.map(s => `${s.slug}:${s.reason}`).join(' ') });
        return { ...selected, overflow, lenient: false };
      }
      if (!refreshed && this.routing.refreshUsage) {
        logSafe('smart-route-refresh', { auto });
        await abortable(this.routing.refreshUsage(), signal);
        refreshed = true;
        continue;
      }
      const pressure = this.routing.router.reservationBlocked(auto, eligible);
      const stale = selected.scores.some(s => s.reason === 'no verified usage' || s.reason.endsWith('needs refresh'));
      if (pressure || stale && this.routing.refreshUsage) {
        if (stale && !waitingForUsage) { logSafe('smart-route-usage-wait', { auto }); waitingForUsage = true; }
        // Wake at the overflow mark so stale telemetry falls through to last-observed dispatch on time.
        const untilOverflow = this.overflowAfterMs - (Date.now() - started);
        await this.routing.router.waitForCapacity(signal, untilOverflow > 0 ? untilOverflow : 5000);
        if (this.routing.refreshUsage) await abortable(this.routing.refreshUsage(), signal);
        continue;
      }
      // Nothing to wait for (logins broken, budgets spent): overflow now rather than fail.
      const paid = overflow ? undefined : this.routing.router.resolve(auto, conversation, true, false, eligible);
      if (paid?.scores.some(s => s.usable)) {
        logSafe('smart-route-overflow', { auto, slug: paid.slug, waited_ms: Date.now() - started });
        return { ...paid, overflow: true, lenient: false };
      }
      for (const score of selected.scores) logSafe('smart-route-blocked', { auto, account: score.usage, reason: score.reason, reservations: pressure });
      throw new BackendError(`No eligible account is available for this model. ${selected.scores.map(s => `${s.slug}: ${s.reason}`).join('; ')}.`);
    }
  }

  /** FIFO admission per auto route. Release the queue as soon as room is reserved, before inference. */
  /** Each select is bounded; queue time behind earlier (bounded) callers does not count against this one. */
  private async admit(context: Context, signal?: AbortSignal) {
    return this.bounded(signal, live => this.admitAvailable(context, live));
  }

  private async admitAvailable(context: Context, signal?: AbortSignal) {
    const previous = this.queues.get(context.auto) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    this.queues.set(context.auto, tail);
    try {
      await abortable(previous, signal);
      for (;;) {
        const { overflow, lenient } = await this.select(context.auto, context.conversation, signal, context.eligible);
        signal?.throwIfAborted();
        // Other auto routes can share this account: recheck and reserve without yielding.
        const selected = this.routing.router.resolve(context.auto, context.conversation, overflow, lenient, context.eligible);
        const score = selected.scores.find(s => s.slug === selected.slug && s.usable);
        if (score) return { slug: selected.slug, finish: this.routing.router.reserve(selected.slug, score.paid) };
      }
    } finally {
      release();
      void tail.then(() => { if (this.queues.get(context.auto) === tail) this.queues.delete(context.auto); });
    }
  }

  track(body: ResponsesBody, auto: string, conversation?: string, eligible?: Eligibility): void {
    this.contexts.set(body, { auto, conversation, attempted: new Set(), ...(eligible ? { eligible } : {}) });
  }
  tracked(body: ResponsesBody): boolean { return body.generate !== false && this.contexts.has(body); }
  inherit(from: ResponsesBody, to: ResponsesBody): void {
    const context = this.contexts.get(from);
    if (context) this.contexts.set(to, context);
  }

  async run<T>(body: ResponsesBody, signal: AbortSignal | undefined, attempt: () => Promise<T>, exposed: () => boolean = () => false): Promise<T> {
    const context = this.contexts.get(body);
    if (!context || body.generate === false) return attempt();
    for (;;) {
      signal?.throwIfAborted();
      const { slug, finish } = await this.admit(context, signal);
      // The request was normalized and its dispatch path chosen for one kind of account (OpenAI upstream
      // or a local backend). Crossing kinds here would send a local slug upstream (or the reverse), so
      // hand it back to Codex as a retryable failure; its retry is normalized for the new account.
      const routed = this.routing.router.config.routes[context.auto]!.some(c => c.slug === body.model);
      const crossing = routed && body.model !== slug && isLocalModel(body.model) !== isLocalModel(slug);
      if (body.model !== slug && !crossing) {
        body.model = slug;
        if (Array.isArray(body.input)) body.input = body.input.filter(item => item.type !== 'reasoning');
      }
      let streaming = false;
      try {
        if (crossing) throw redispatch(String(body.model), slug, context.auto);
        const result = await attempt();
        if (result instanceof Response && result.status === 401) {
          await result.body?.cancel();
          throw accountAuthRequired('Account login rejected; sign in again to its isolated profile.');
        }
        if (result instanceof Response && result.status === 429) {
          const { fields } = await upstreamFailure(result.clone());
          if (quotaFields(fields)) {
            await result.body?.cancel();
            throw new UpstreamStatusError('Account usage limit reached', 429, fields);
          }
        }
        if (result instanceof Response && result.body) {
          streaming = true;
          const reader = result.body.getReader();
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try { const next = await reader.read(); if (next.done) { finish(); controller.close(); } else controller.enqueue(next.value); }
              catch (error) { finish(); controller.error(error); }
            },
            async cancel(reason) { finish(); await reader.cancel(reason); },
          });
          return new Response(stream, { status: result.status, statusText: result.statusText, headers: result.headers }) as T;
        }
        return result;
      } catch (error) {
        const authFailure = isAccountAuthFailure(error);
        const quotaFailure = error instanceof ClaudeUsageLimitError || error instanceof UpstreamStatusError && quotaFields(error.fields);
        if ((!authFailure && !quotaFailure) || signal?.aborted || error instanceof RedispatchError) throw error;
        const failed = this.routing.router.config.routes[context.auto]!.find(c => c.slug === body.model);
        if (!failed) throw error;
        context.attempted.add(failed.slug);
        if (authFailure) this.routing.authFailed(failed.usage);
        else this.routing.router.quotaFailed(failed.usage, error instanceof ClaudeUsageLimitError ? error.resetsAt
          : error instanceof UpstreamStatusError && typeof error.fields.resets_at === 'number' ? error.fields.resets_at : undefined);
        // Quarantine the refused account even after output, but never replay delivered output.
        if (exposed()) throw error;
        const { slug, scores } = this.routing.router.resolve(context.auto, context.conversation, false, false, context.eligible);
        if (!scores.some(s => s.slug === slug && s.usable)) {
          if (this.routing.refreshUsage && this.routing.router.reservationBlocked(context.auto, context.eligible)) continue;
          throw error;
        }
        if (context.attempted.has(slug)) throw error;
        if (isLocalModel(failed.slug) !== isLocalModel(slug)) throw redispatch(failed.slug, slug, context.auto);
        logSafe(authFailure ? 'smart-auth-failover' : 'smart-quota-failover', { auto: context.auto, from: failed.slug, to: slug });
        body.model = slug;
        // Account-bound reasoning must not cross logins; user messages, tools and tool results survive.
        if (Array.isArray(body.input)) body.input = body.input.filter(item => item.type !== 'reasoning');
      } finally { if (!streaming) finish(); }
    }
  }
}

/** A retryable 503: Codex resends the turn, and the router routes it afresh (the refused account is
 * already quarantined, so the retry lands on the other kind of account with a matching dispatch path). */
class RedispatchError extends UpstreamStatusError {}
function redispatch(from: string, to: string, auto: string): RedispatchError {
  logSafe('smart-redispatch', { auto, from, to });
  return new RedispatchError('Switching accounts; Codex will retry this turn', 503, {});
}
