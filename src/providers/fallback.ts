import { CrossCheck, EmptyListingError, FailoverProvider, LabelItem, ProviderClient, SkipKnown, TipInfo, TxNotFoundError, TxPosition } from './provider';

export type FallbackMember = ProviderClient & {
  fetchNativeScript?(policyId: string): Promise<unknown | null>;
  /** The network magic of the chain the member serves, from its genesis endpoint. */
  getNetworkMagic?(): Promise<number | undefined>;
};

/** A member that serves another chain than the configured one. */
class NetworkMismatchError extends Error {}

export interface FallbackOptions {
  /** A member whose tip block is older than this many seconds is stale. Default 600, where Koios's own instance health check drops an instance. */
  maxLagSeconds?: number;
  /** A member's tip is checked at most this often. Default 300000. */
  healthIntervalMs?: number;
  /** A failed member is not tried first again for this long. Default 300000. */
  cooldownMs?: number;
  now?: () => number;
  warn?: (msg: string, info?: Record<string, unknown>) => void;
  error?: (msg: string, info?: Record<string, unknown>) => void;
  /** The magic of the configured network (mainnet 764824073, preprod 1, preview 2). A member that reports another one is out of service until restart. */
  networkMagic?: number;
}

interface MemberState {
  cooldownUntil: number;
  health?: { at: number; stale: boolean; lagSeconds?: number; tip: TipInfo };
  networkCheckedAt?: number;
  /** The member's chain was confirmed to be the configured network's; checked once per process, and a later mismatch still bans it. */
  networkVerified?: boolean;
}

interface RunInfo {
  /** The first failure of the member serving this run that the run's caller handled itself. */
  failure?: unknown;
  /** Tips of other members read by cross-checks in this run. */
  tips: Map<string, TipInfo>;
  /** Whether a lookup that should succeed did, per other member, in this run. */
  proven: Map<string, boolean>;
  /** Members this run has used, the current one included. */
  tried: Set<string>;
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * A provider over an ordered list of members, first preferred. The follower runs each poll and each rollback
 * check through `run`, which serves the whole run from one member (listings from two members are never mixed,
 * because they cut pages differently) and repeats it on the next member when that one fails.
 *
 * A member fails when a call to it throws anything but TxNotFoundError, when its tip block is older than the
 * lag bound, or when the caller reports that its listing was empty while rows are stored. A failed member
 * cools down and is not tried first again until the cool-down ends; when every member is cooling down they are
 * tried in order. Each member is tried at most once per run.
 */
export class FallbackProvider implements FailoverProvider {
  readonly checkpointKey: string;
  private readonly maxLagSeconds: number;
  private readonly healthIntervalMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly warn: (msg: string, info?: Record<string, unknown>) => void;
  private readonly states = new Map<string, MemberState>();
  /** Errors thrown by calls to a member, as opposed to errors from the store or the follower's own checks. */
  private readonly memberErrors = new WeakSet<object>();
  private readonly foreignErrors = new WeakSet<object>();
  private readonly error: (msg: string, info?: Record<string, unknown>) => void;
  private readonly networkMagic: number | undefined;
  /** Members that serve another chain, until restart. */
  private readonly banned = new Set<string>();
  private lastServed: string | undefined;
  private current: FallbackMember;
  private runInfo: RunInfo | undefined;

  constructor(private readonly members: FallbackMember[], options: FallbackOptions = {}) {
    if (members.length < 2) throw new Error('a fallback provider needs at least two members');
    const names = members.map((m) => m.name);
    if (new Set(names).size !== names.length) throw new Error(`fallback members must have distinct names: ${names.join(', ')}`);
    this.checkpointKey = [...names].sort().join('+');
    this.maxLagSeconds = options.maxLagSeconds ?? 600;
    this.healthIntervalMs = options.healthIntervalMs ?? 300_000;
    this.cooldownMs = options.cooldownMs ?? 300_000;
    this.now = options.now ?? Date.now;
    this.warn = options.warn ?? ((msg, info) => console.warn(msg, info));
    this.error = options.error ?? ((msg, info) => console.error(msg, info));
    this.networkMagic = options.networkMagic;
    for (const m of members) this.states.set(m.name, { cooldownUntil: 0 });
    this.current = members[0];
  }

  /** The member that serves the current run (the preferred one between runs); stored rows record it. */
  get name(): string {
    return this.current.name;
  }

  getPageSize(): number {
    return this.current.getPageSize();
  }

  getTip(): Promise<TipInfo> {
    return this.call(() => this.current.getTip());
  }

  listPage(page: number, order: 'asc' | 'desc', count: number, skipKnown?: SkipKnown): Promise<LabelItem[]> {
    // An error from the caller's own callback (a store error) is not the member's.
    const callback: SkipKnown | undefined =
      skipKnown &&
      (async (hashes) => {
        try {
          return await skipKnown(hashes);
        } catch (err) {
          if (typeof err === 'object' && err !== null) this.foreignErrors.add(err);
          throw err;
        }
      });
    return this.call(() => this.current.listPage(page, order, count, callback));
  }

  fetchTx(txHash: string): Promise<TxPosition> {
    return this.call(() => this.current.fetchTx(txHash));
  }

  /**
   * Nothing in validation calls this any more; it stays so a script can still be read from any member. An error counts against the member, so the run is repeated on the next member.
   * A null answer (no such script) is an answer and does not.
   */
  async fetchNativeScript(policyId: string): Promise<unknown | null> {
    const m = this.current;
    return m.fetchNativeScript ? this.call(() => m.fetchNativeScript!(policyId)) : null;
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof TxNotFoundError) && typeof err === 'object' && err !== null && !this.foreignErrors.has(err)) this.memberErrors.add(err);
      throw err;
    }
  }

  private counts(err: unknown): boolean {
    return err instanceof EmptyListingError || (typeof err === 'object' && err !== null && this.memberErrors.has(err));
  }

  noteFailure(err: unknown): boolean {
    if (!this.counts(err)) return false;
    if (this.runInfo && this.runInfo.failure === undefined) this.runInfo.failure = err;
    return true;
  }

  private state(m: FallbackMember): MemberState {
    return this.states.get(m.name)!;
  }

  private cooling(m: FallbackMember): boolean {
    return this.state(m).cooldownUntil > this.now();
  }

  /** The member that would serve next, for the log: in order, not in `skip`, not banned, and not cooling if any is not. */
  private nextName(skip: Set<string>): string {
    const left = this.members.filter((m) => !skip.has(m.name) && !this.banned.has(m.name));
    return (left.find((m) => !this.cooling(m)) ?? left[0])?.name ?? 'none';
  }

  /** `retrying` is the set of members this run has used, when the run is about to continue on another; empty when the next run decides. */
  private fail(m: FallbackMember, why: string, retrying: Set<string>): void {
    const st = this.state(m);
    st.cooldownUntil = this.now() + this.cooldownMs;
    st.health = undefined;
    this.warn('provider member failed; cooling down', {
      member: m.name,
      reason: why,
      cooldownMs: this.cooldownMs,
      next: this.nextName(new Set([...retrying, m.name])),
    });
  }

  private stale(tip: TipInfo): number | undefined {
    if (tip.time === undefined) return undefined;
    const lag = this.now() / 1000 - tip.time;
    return lag > this.maxLagSeconds ? lag : undefined;
  }

  /**
   * Compares the member's chain with the configured network. Until it has matched once, the member cannot serve or
   * corroborate: a failed or incomplete genesis answer is logged at error and the check is retried at the next health
   * check. After one match a later genesis error is logged and ignored, because nothing else uses that endpoint, but a
   * later mismatch still bans the member until restart.
   */
  private async ensureNetwork(m: FallbackMember): Promise<void> {
    if (this.networkMagic === undefined || !m.getNetworkMagic) return;
    const st = this.state(m);
    if (st.networkVerified && st.networkCheckedAt !== undefined && this.now() - st.networkCheckedAt < this.healthIntervalMs) return;
    let magic: number | undefined;
    try {
      magic = await this.call(() => m.getNetworkMagic!());
    } catch (err) {
      this.error(st.networkVerified ? 'network check failed; the member was verified before and stays in service' : 'network check failed; the member cannot serve until it is verified', {
        member: m.name,
        error: reason(err),
      });
      if (st.networkVerified) {
        st.networkCheckedAt = this.now();
        return;
      }
      throw err;
    }
    if (magic !== undefined && magic !== this.networkMagic) {
      this.banned.add(m.name);
      this.error('provider member serves another network than the configured one; out of service until restart', { member: m.name, networkMagic: magic, expected: this.networkMagic });
      throw new NetworkMismatchError(`${m.name} reports network magic ${magic}, expected ${this.networkMagic}`);
    }
    st.networkCheckedAt = this.now();
    if (magic === undefined) {
      if (st.networkVerified) return;
      this.error('network check answered without a network magic; the member cannot serve until it is verified', { member: m.name });
      throw new Error(`${m.name} did not report a network magic`);
    }
    st.networkVerified = true;
  }

  /** The member's tip, at most once per health interval. Errors propagate. */
  private async health(m: FallbackMember): Promise<NonNullable<MemberState['health']>> {
    const st = this.state(m);
    if (st.health && this.now() - st.health.at < this.healthIntervalMs) return st.health;
    await this.ensureNetwork(m);
    const tip = await this.call(() => m.getTip());
    const lagSeconds = tip.time === undefined ? undefined : this.now() / 1000 - tip.time;
    st.health = { at: this.now(), stale: lagSeconds !== undefined && lagSeconds > this.maxLagSeconds, lagSeconds, tip };
    return st.health;
  }

  /**
   * The next member to serve a run: in order, skipping tried, banned and cooling ones, and skipping stale ones. A stale
   * member is kept in `reserve`: when no fresh member is left, the one with the newest tip serves (the chain itself may
   * have paused), also when a fresh member failed after the stale one was passed over.
   */
  private async pick(tried: Set<string>, reserve: { m: FallbackMember; tip: TipInfo; lag: number | undefined }[]): Promise<FallbackMember | undefined> {
    for (;;) {
      const untried = this.members.filter((m) => !tried.has(m.name) && !this.banned.has(m.name));
      const m = untried.find((x) => !this.cooling(x)) ?? untried[0];
      if (!m) break;
      try {
        const h = await this.health(m);
        if (!h.stale) {
          for (const s of reserve) if (!this.cooling(s.m)) this.fail(s.m, `tip block is ${Math.round(s.lag ?? 0)} seconds old, over the limit of ${this.maxLagSeconds}`, new Set([...tried, m.name]));
          return m;
        }
        tried.add(m.name);
        reserve.push({ m, tip: h.tip, lag: h.lagSeconds });
      } catch (err) {
        tried.add(m.name);
        if (!(err instanceof NetworkMismatchError)) this.fail(m, `tip request failed: ${reason(err)}`, tried);
      }
    }
    if (!reserve.length) return undefined;
    // Every member left is stale: use the one with the newest tip and do not cycle.
    const best = reserve.reduce((a, b) => (b.tip.height > a.tip.height || (b.tip.height === a.tip.height && b.tip.slot > a.tip.slot) ? b : a));
    reserve.length = 0; // no cycling between stale members
    this.warn('no provider member has a fresh tip; using the one with the newest tip', { member: best.m.name, lagSeconds: Math.round(best.lag ?? 0) });
    return best.m;
  }

  /** Every change of the serving member is logged with its reason, the return to the preferred member included. */
  private noteSwitch(m: FallbackMember): void {
    const from = this.lastServed;
    this.lastServed = m.name;
    if (from === undefined || from === m.name) return;
    const was = this.members.find((x) => x.name === from)!;
    const why = this.members.indexOf(m) < this.members.indexOf(was)
      ? 'a member preferred to the previous one is available again'
      : this.cooling(was)
        ? 'the previous member failed and is cooling down'
        : 'the previous member was not usable for this run';
    this.warn('provider member changed', { from, to: m.name, reason: why });
  }

  async run<T>(fn: (member: string) => Promise<T>): Promise<T> {
    const tried = new Set<string>();
    const reserve: { m: FallbackMember; tip: TipInfo; lag: number | undefined }[] = [];
    let last: unknown;
    for (;;) {
      const m = await this.pick(tried, reserve);
      if (!m) throw last ?? new Error('no provider member answered');
      tried.add(m.name);
      this.current = m;
      this.noteSwitch(m);
      const info: RunInfo = { tips: new Map(), proven: new Map(), tried };
      this.runInfo = info;
      try {
        const out = await fn(m.name);
        // The caller handled a failure of this member itself (a sweep that failed, a lookup that errored).
        if (info.failure !== undefined) this.fail(m, reason(info.failure), new Set());
        return out;
      } catch (err) {
        const failure = info.failure ?? (this.counts(err) ? err : undefined);
        if (failure === undefined) throw err;
        last = err;
        this.fail(m, reason(failure), tried);
      } finally {
        this.runInfo = undefined;
      }
    }
  }

  /**
   * Whether `m` shows that its "not found" means something: a transaction the run's member lists and stores, looked up
   * successfully on `m` in this run. A member that answers not found to everything proves nothing.
   */
  private async proves(m: FallbackMember, proofs: TxPosition[]): Promise<boolean> {
    const seen = this.runInfo?.proven.get(m.name);
    if (seen !== undefined) return seen;
    let ok = false;
    for (const p of proofs.slice(0, 3)) {
      try {
        await this.call(() => m.fetchTx(p.txHash));
        ok = true;
        break;
      } catch (err) {
        if (!(err instanceof TxNotFoundError)) throw err;
      }
    }
    this.runInfo?.proven.set(m.name, ok);
    return ok;
  }

  async crossCheck(txHash: string, deepEnough: (tip: TipInfo) => boolean, proofs: TxPosition[] = []): Promise<CrossCheck> {
    // A member that failed earlier in this same run (on a listing request, say) still answered the lookups of this
    // check, each paired with its own tip and proof from this call, so it is asked again like one that is not cooling.
    const others = this.members.filter((m) => m !== this.current && (!this.cooling(m) || this.runInfo?.tried.has(m.name)) && !this.banned.has(m.name));
    let corroborated = false;
    for (const m of others) {
      try {
        await this.ensureNetwork(m);
        let tip = this.runInfo?.tips.get(m.name);
        if (!tip) {
          tip = await this.call(() => m.getTip());
          this.runInfo?.tips.set(m.name, tip);
        }
        // A member whose tip is stale cannot say what is on the chain now: it does not answer.
        const lag = this.stale(tip);
        if (lag !== undefined) {
          this.fail(m, `tip block is ${Math.round(lag)} seconds old during a cross-check, over the limit of ${this.maxLagSeconds}`, new Set());
          continue;
        }
        try {
          const position = await this.call(() => m.fetchTx(txHash));
          return { found: { position, provider: m.name }, corroborated: false };
        } catch (err) {
          if (!(err instanceof TxNotFoundError)) throw err;
          if (deepEnough(tip) && (await this.proves(m, proofs))) corroborated = true;
        }
      } catch (err) {
        if (err instanceof NetworkMismatchError) continue;
        this.fail(m, `cross-check failed: ${reason(err)}`, new Set());
      }
    }
    return { corroborated };
  }
}
