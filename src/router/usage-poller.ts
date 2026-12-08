// Keeps a fresh usage snapshot for every account an auto model can use, so the smart router sees usage
// spent anywhere (other Macs, Claude Code, the web), not only through this router. Read-only: GPT
// accounts via native `account/rateLimits/read`, Claude accounts via the OAuth usage endpoint with the
// profile's shared inference authorizer, so polling and inference never rotate separate token copies.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../json';
import { logSafe } from '../log';
import { nativeAccountRequest } from './account-upstream';
import { AccountAuthenticationError, accountAuthRequired, UsageLookupError } from '../backends/contract';
import type { UsageSnapshot, UsageWindow } from './smart-route';

export type UsageSource =
  | { kind: 'codex'; home: string; binary: string }
  | { kind: 'claude'; configDir: string; routerSnapshot?: string }
  // A supplier with no usage endpoint (a Cursor seat). Always reads as unused, so put it on a route
  // as a `pooled`-tier candidate: it serves only when no work or personal included allowance can.
  | { kind: 'unmetered' };

const MONTH_MIN = 30 * 1440;

/** The constant reading for an unmetered source: one empty window, never blocked by usage. */
export function unmeteredSnapshot(now: number): UsageSnapshot {
  return { updatedAt: now, windows: [{ name: 'monthly', used: 0, resetsAt: null, minutes: MONTH_MIN }] };
}
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined;
const epoch = (v: unknown) => num(v) ?? (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Math.floor(Date.parse(v) / 1000) : null);

function claudeCredits(body: Record<string, unknown>, now: number): UsageSnapshot['credits'] {
  const spend = isRecord(body.spend) ? body.spend : undefined;
  const extra = isRecord(body.extra_usage) ? body.extra_usage : undefined;
  const amount = (v: unknown, exponent: unknown): number | undefined => {
    const n = num(v), e = num(exponent) ?? 2;
    return n !== undefined && e >= 0 && e <= 6 ? n / 10 ** e : undefined;
  };
  const usedObject = spend && isRecord(spend.used) ? spend.used : undefined;
  const limitObject = spend && isRecord(spend.limit) ? spend.limit : undefined;
  const used = usedObject ? amount(usedObject.amount_minor, usedObject.exponent) : amount(extra?.used_credits, extra?.decimal_places);
  const limit = limitObject ? amount(limitObject.amount_minor, limitObject.exponent) : spend?.limit === null || extra?.monthly_limit === null ? null : amount(extra?.monthly_limit, extra?.decimal_places);
  const enabled = typeof spend?.enabled === 'boolean' ? spend.enabled : extra?.is_enabled;
  if (used === undefined || limit === undefined || typeof enabled !== 'boolean') return undefined;
  const currency = typeof usedObject?.currency === 'string' ? usedObject.currency : typeof extra?.currency === 'string' ? extra.currency : 'USD';
  return { enabled, used, limit, currency, observedAt: now, resetsAt: epoch(spend?.resets_at ?? extra?.resets_at) };
}

/** Native Codex `account/rateLimits/read` result → snapshot. */
export function codexSnapshot(result: unknown, now: number): UsageSnapshot | undefined {
  const limits = isRecord(result) && isRecord(result.rateLimits) ? result.rateLimits : undefined;
  if (!limits) return undefined;
  const windows: UsageWindow[] = [];
  for (const name of ['primary', 'secondary'] as const) {
    const w = limits[name];
    const used = isRecord(w) ? num(w.usedPercent) : undefined;
    if (isRecord(w) && used !== undefined) windows.push({ name: (num(w.windowDurationMins) ?? 0) <= 360 ? 'five_hour' : 'weekly', used: used / 100, resetsAt: epoch(w.resetsAt), minutes: num(w.windowDurationMins) ?? 10_080 });
  }
  const individual = limits.individualLimit;
  if (isRecord(individual)) {
    const remaining = num(individual.remainingPercent);
    const used = remaining !== undefined ? 1 - remaining / 100 : (num(individual.used) ?? 0) / (num(individual.limit) || 1);
    windows.push({ name: 'monthly', used: Math.min(1, Math.max(0, used)), resetsAt: epoch(individual.resetsAt), minutes: MONTH_MIN });
  }
  const credits = isRecord(limits.credits) ? limits.credits : {};
  const snap: UsageSnapshot = { updatedAt: now, windows, overage: credits.hasCredits === true };
  const resets = windows.map(w => w.resetsAt ?? 0);
  if (limits.spendControlReached === true) { snap.blocked = 'spend limit reached'; snap.blockedUntil = isRecord(individual) ? epoch(individual.resetsAt) : null; }
  else if (typeof limits.rateLimitReachedType === 'string') { snap.blocked = `limit reached (${limits.rateLimitReachedType})`; snap.blockedUntil = resets.length ? Math.max(...resets) : null; }
  if (isRecord(result) && result.ordinaryUsageAllowed === false && !snap.blocked) { snap.blocked = 'ordinary usage not allowed'; snap.blockedUntil = null; }
  // A free plan reports usage windows and even a credit balance, but GPT models reject its requests.
  if (limits.planType === 'free' && !snap.blocked) { snap.blocked = 'free plan'; snap.blockedUntil = null; }
  return snap;
}

/** Claude OAuth `/api/oauth/usage` body → snapshot (utilization is a percentage). */
export function claudeOauthSnapshot(body: unknown, now: number): UsageSnapshot | undefined {
  if (!isRecord(body)) return undefined;
  const windows: UsageWindow[] = [];
  for (const [key, minutes] of [['five_hour', 300], ['seven_day', 10_080], ['seven_day_opus', 10_080]] as const) {
    const w = body[key];
    const used = isRecord(w) ? num(w.utilization) : undefined;
    if (isRecord(w) && used !== undefined) windows.push({ name: key, used: used / 100, resetsAt: epoch(w.resets_at), minutes });
  }
  const extra = isRecord(body.extra_usage) ? body.extra_usage : {};
  const credits = claudeCredits(body, now);
  const enabled = credits?.enabled ?? (typeof extra.is_enabled === 'boolean' ? extra.is_enabled : undefined);
  return { updatedAt: now, windows, overage: enabled === true,
    ...(enabled !== undefined ? { creditAccess: { allowed: enabled, observedAt: now } } : {}), ...(credits ? { credits } : {}) };
}

/** The router's own per-response Claude snapshot (claude-*-usage.json) → snapshot. */
export function claudeRouterSnapshot(raw: unknown): UsageSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  const windows: UsageWindow[] = [];
  for (const [key, w] of [['five_hour', raw.five_hour], ['seven_day', raw.seven_day], ...Object.entries(isRecord(raw.model_windows) ? raw.model_windows : {})] as [string, unknown][]) {
    const used = isRecord(w) ? num(w.used_percent) : undefined;
    if (isRecord(w) && used !== undefined) windows.push({ name: key, used: used / 100, resetsAt: epoch(w.resets_at), minutes: num(w.window_minutes) ?? (key === 'five_hour' ? 300 : 10_080) });
  }
  const snap: UsageSnapshot = { updatedAt: num(raw.updated_at) ?? 0, windows, overage: raw.overage_status === 'allowed' };
  if (raw.overage_status === 'allowed' || raw.overage_status === 'rejected') snap.creditAccess = { allowed: raw.overage_status === 'allowed', observedAt: snap.updatedAt };
  if (raw.status === 'rejected' && raw.overage_status !== 'allowed') { snap.blocked = 'rejected'; snap.blockedUntil = Math.max(0, ...windows.map(w => w.resetsAt ?? 0)) || null; }
  return snap;
}

/** Response headers can be rounded or omit windows present in OAuth. Keep the highest same-window
 * reading, preserve billing/blocks, and accept a lower value only for a newly verified reset window. */
export function mergeUsageSnapshots(a: UsageSnapshot, b: UsageSnapshot): UsageSnapshot {
  const [older, newer] = a.updatedAt <= b.updatedAt ? [a, b] : [b, a];
  const windows = new Map(older.windows.filter(w => w.resetsAt == null || w.resetsAt > newer.updatedAt)
    .map(w => [w.name, { ...w, observedAt: w.observedAt ?? older.updatedAt }]));
  for (const w of newer.windows) {
    const old = windows.get(w.name);
    const sameReset = old && (old.resetsAt === w.resetsAt || old.resetsAt != null && w.resetsAt != null && Math.abs(old.resetsAt - w.resetsAt) <= 1);
    windows.set(w.name, { ...w, observedAt: w.observedAt ?? newer.updatedAt, ...(sameReset ? { used: Math.max(old.used, w.used) } : {}) });
  }
  // The newer reading owns open-ended blocks: a provider flag that clears (ordinaryUsageAllowed flips
  // back, a plan returns) must unblock at the next poll. Only a dated older block outlives it.
  const activeBlock = newer.blocked && (newer.blockedUntil == null || newer.blockedUntil > newer.updatedAt) ? newer
    : older.blocked && older.blockedUntil != null && older.blockedUntil > newer.updatedAt ? older : undefined;
  return { ...newer, updatedAt: newer.updatedAt, windows: [...windows.values()],
    overage: a.overage === true || b.overage === true,
    ...(newer.credits ?? older.credits ? { credits: newer.credits ?? older.credits } : {}),
    ...(newer.creditAccess ?? older.creditAccess ? { creditAccess: newer.creditAccess ?? older.creditAccess } : {}),
    ...(activeBlock ? { blocked: activeBlock.blocked, blockedUntil: activeBlock.blockedUntil } : {}),
  };
}

async function claudeToken(configDir: string): Promise<string | undefined> {
  const service = `Claude Code-credentials-${createHash('sha256').update(configDir).digest('hex').slice(0, 8)}`;
  const child = Bun.spawn(['security', 'find-generic-password', '-s', service, '-w'], { stdout: 'pipe', stderr: 'ignore' });
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) return undefined;
  try { const parsed: unknown = JSON.parse(text.trim()); return isRecord(parsed) && isRecord(parsed.claudeAiOauth) && typeof parsed.claudeAiOauth.accessToken === 'string' ? parsed.claudeAiOauth.accessToken : undefined; }
  catch { return undefined; }
}

export class UsagePoller {
  private polled: Record<string, UsageSnapshot> = {};
  private unhealthy: Record<string, { failedAt: number }> = {};
  private timer?: ReturnType<typeof setInterval>;
  private polling?: Promise<void>;
  private lastAttempt = 0;
  private lastAdmissionRefresh = 0;
  private failures = new Map<string, { count: number; retryAt: number }>();
  private probes = new Map<string, number>();
  private routerSnapshotCache = new Map<string, { mtimeMs: number; size: number; snapshot?: UsageSnapshot }>();
  constructor(private sources: Record<string, UsageSource>, private stateDir: string, private intervalMs = 5 * 60_000,
    private options: { readClaudeUsage?: (configDir: string) => Promise<unknown>; probeClaudeLimits?: (configDir: string) => Promise<unknown>; authFailureCommand?: string[]; authRecoveryCommand?: string[] } = {}) {
    try { const saved: unknown = JSON.parse(readFileSync(join(stateDir, 'usage-snapshots.json'), 'utf8')); if (isRecord(saved)) this.polled = saved as Record<string, UsageSnapshot>; } catch {}
    try {
      const saved: unknown = JSON.parse(readFileSync(join(stateDir, 'account-health.json'), 'utf8'));
      if (isRecord(saved)) for (const [id, value] of Object.entries(saved))
        if (Object.hasOwn(sources, id) && isRecord(value) && typeof value.failedAt === 'number') this.unhealthy[id] = { failedAt: value.failedAt };
    } catch {}
  }

  start(): this { void this.poll(); this.timer = setInterval(() => void this.poll(), this.intervalMs); this.timer.unref?.(); return this; }
  stop(): void { clearInterval(this.timer); }

  /** Newest of the polled snapshot and the router's own per-response Claude snapshot. */
  snapshots(): Record<string, UsageSnapshot | undefined> {
    const out: Record<string, UsageSnapshot | undefined> = { ...this.polled };
    for (const [id, source] of Object.entries(this.sources)) {
      if (source.kind !== 'claude' || !source.routerSnapshot) continue;
      const file = join(this.stateDir, source.routerSnapshot);
      let stat;
      try { stat = statSync(file); } catch { this.routerSnapshotCache.delete(file); continue; }
      let cached = this.routerSnapshotCache.get(file);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        let snapshot: UsageSnapshot | undefined;
        try { snapshot = claudeRouterSnapshot(JSON.parse(readFileSync(file, 'utf8'))); } catch {}
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, snapshot };
        this.routerSnapshotCache.set(file, cached);
      }
      if (cached.snapshot) out[id] = out[id] ? mergeUsageSnapshots(out[id]!, cached.snapshot) : cached.snapshot;
    }
    // Credential health is independent of usage: a newer quota snapshot cannot revive a bad login.
    for (const id of Object.keys(this.unhealthy)) out[id] = { ...(out[id] ?? { updatedAt: 0, windows: [] }), blocked: 'authentication required', blockedUntil: null };
    return out;
  }

  markAuthFailure(id: string): void {
    if (this.unhealthy[id]) return;
    this.unhealthy[id] = { failedAt: Date.now() / 1000 };
    this.saveHealth();
    logSafe('account-auth-required', { account: id });
    this.notifyAuth(id, false);
  }

  private notifyAuth(id: string, recovered: boolean): void {
    const command = recovered ? this.options.authRecoveryCommand : this.options.authFailureCommand;
    if (command?.length) {
      try {
        const child = Bun.spawn([...command, id], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
        void child.exited.then(code => { if (code) logSafe('account-auth-notification-failed', { account: id, exit: code }); });
      } catch { logSafe('account-auth-notification-failed', { account: id }); }
    }
  }

  private saveHealth(): void {
    try { writeFileSync(join(this.stateDir, 'account-health.json'), JSON.stringify(this.unhealthy, null, 2), { mode: 0o600 }); }
    catch { logSafe('account-health-save-failed'); }
  }

  /** Cold-start missing usage awaits one poll; once snapshots exist, serve stale while refreshing in the background. */
  async ensureFresh(): Promise<void> {
    const now = Date.now() / 1000;
    const snapshots = this.snapshots();
    const ids = Object.keys(this.sources);
    if (ids.some(id => !snapshots[id])) {
      if (this.polling) return this.polling;
      if (now - this.lastAttempt >= 30) await this.poll();
      return;
    }
    if (!this.polling && now - this.lastAttempt >= 30 && ids.some(id => now - snapshots[id]!.updatedAt >= 60)) {
      void this.poll();
    }
  }

  /** Reservation pressure needs a new provider observation, even inside the normal cache TTL.
   * Coalesce callers and rate-limit retries when the provider is unavailable or work is active. */
  async refreshForAdmission(): Promise<void> {
    if (this.polling) return this.polling;
    const now = Date.now() / 1000;
    if (now - this.lastAdmissionRefresh < 5) return;
    this.lastAdmissionRefresh = now;
    await this.poll();
  }

  poll(): Promise<void> {
    return this.polling ??= this.pollOnce().finally(() => { this.polling = undefined; });
  }

  /** A rate-limited usage endpoint must not freeze an account on stale data: a one-token request
   * returns the same unified limits in its headers (written to the account's router snapshot). */
  private async probe(id: string, source: UsageSource): Promise<void> {
    if (source.kind !== 'claude' || !source.routerSnapshot || !this.options.probeClaudeLimits || this.unhealthy[id]) return;
    const now = Date.now();
    if (now - (this.probes.get(id) ?? 0) < 120_000) return;
    this.probes.set(id, now);
    try { const ok = await this.options.probeClaudeLimits(source.configDir); logSafe('usage-probe', { account: id, ok: ok !== false }); }
    catch (error) { logSafe('usage-probe', { account: id, ok: false, authentication: error instanceof AccountAuthenticationError }); }
  }

  private async pollOnce(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    this.lastAttempt = now;
    await Promise.all(Object.entries(this.sources).map(async ([id, source]) => {
      if ((this.failures.get(id)?.retryAt ?? 0) > Date.now()) { await this.probe(id, source); return; }
      const health = this.unhealthy[id];
      try {
        let snap: UsageSnapshot | undefined;
        if (source.kind === 'unmetered') snap = unmeteredSnapshot(now);
        else if (source.kind === 'codex') snap = codexSnapshot(await nativeAccountRequest({ home: source.home, binary: source.binary, prefix: id }, 'account/rateLimits/read', {}), now);
        else {
          if (this.options.readClaudeUsage) snap = claudeOauthSnapshot(await this.options.readClaudeUsage(source.configDir), now);
          else {
            const token = await claudeToken(source.configDir);
            if (!token) throw accountAuthRequired('Claude login unavailable');
            const res = await fetch('https://api.anthropic.com/api/oauth/usage', { headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': 'codex-subscription-proxy-usage/1.0' }, signal: AbortSignal.timeout(15_000) });
            if (res.status === 401) { await res.body?.cancel(); throw accountAuthRequired('Claude login rejected'); }
            if (!res.ok) { await res.body?.cancel(); throw new UsageLookupError(res.status, res.headers.get('retry-after')); }
            snap = claudeOauthSnapshot(await res.json(), now);
          }
        }
        if (!snap?.windows.length) throw new Error('Usage windows unavailable');
        this.failures.delete(id);
        this.polled[id] = this.polled[id] ? mergeUsageSnapshots(this.polled[id]!, snap) : snap;
        if (health && this.unhealthy[id] === health) { delete this.unhealthy[id]; this.saveHealth(); logSafe('account-auth-recovered', { account: id }); this.notifyAuth(id, true); }
        appendFileSync(join(this.stateDir, 'usage-history.jsonl'), JSON.stringify({ at: now, account: id, snapshot: snap }) + '\n');
      } catch (error) {
        if (error instanceof AccountAuthenticationError) this.markAuthFailure(id);
        const count = (this.failures.get(id)?.count ?? 0) + 1;
        // Admission callers share this per-account backoff. A storm of chats must not prolong a 429.
        const delay = Math.max(Math.min(300_000, (error instanceof UsageLookupError && error.status === 429 ? 60_000 : 5000) * 2 ** Math.min(count - 1, 6)), error instanceof UsageLookupError ? error.retryAfterMs ?? 0 : 0);
        this.failures.set(id, { count, retryAt: Date.now() + delay });
        if (error instanceof UsageLookupError) await this.probe(id, source);
        logSafe('usage-poll', { account: id, failed: true, status: error instanceof UsageLookupError ? error.status : undefined,
          failure: error instanceof AccountAuthenticationError ? 'authentication' : error instanceof UsageLookupError ? 'http' : 'unavailable', retry_ms: delay, at: now });
      }
    }));
    try { writeFileSync(join(this.stateDir, 'usage-snapshots.json'), JSON.stringify(this.polled, null, 2)); } catch {}
  }
}

export function loadUsageSources(raw: unknown): Record<string, UsageSource> {
  const out: Record<string, UsageSource> = {};
  if (!isRecord(raw)) return out;
  for (const [id, s] of Object.entries(raw)) {
    if (!isRecord(s)) continue;
    if (s.kind === 'codex' && typeof s.home === 'string') out[id] = { kind: 'codex', home: s.home, binary: typeof s.binary === 'string' ? s.binary : 'codex' };
    else if (s.kind === 'claude' && typeof s.configDir === 'string') out[id] = { kind: 'claude', configDir: s.configDir, routerSnapshot: typeof s.routerSnapshot === 'string' ? s.routerSnapshot : undefined };
    else if (s.kind === 'unmetered') out[id] = { kind: 'unmetered' };
  }
  return out;
}
