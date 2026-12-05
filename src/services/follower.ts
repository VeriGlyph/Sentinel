import { CertificateRecord } from '../models/certificate';
import { EmptyListingError, FailoverProvider, LabelItem, ProviderCheckpoint, ProviderClient, ProviderEvent, TxNotFoundError, TxPosition } from '../providers/provider';
import { ingestProviderEvents, scopeIdOfEvent } from './certificate-ingestion';
import { applyScopeChange, ScopeChange } from './rejudge';
import { InMemoryCertificateStore } from './certificate-service';
import { PgCertificateStore } from './db';

type Store = InMemoryCertificateStore | PgCertificateStore;

/** A "not found" retires a row only when the tip is at least this many blocks and slots (15 minutes) past it. */
const MIN_BLOCKS_BEHIND_TIP = 10;
const MIN_SLOTS_BEHIND_TIP = 900;
const MAX_WINDOW_PAGES = 100;
const INDEX_LOOKUPS_PER_RUN = 50;
/** A row the index fill could not place is left alone for this many runs. */
const INDEX_RETRY_RUNS = 24;

export interface FollowerOptions {
  /** Transactions below this block height are not ingested. Unset or 0 disables the filter. */
  startHeight?: number;
  /** How many items the tip probe asks for. Larger gaps are read with further pages of the same size. */
  tipCount?: number;
  /** Pages the tip walk may read in one step before it hands over to the backfill. Default 20. */
  maxTipPages?: number;
  /** How often the whole label is re-listed oldest first to find registrations the tip walk missed. Default one hour; 0 disables. */
  reconcileIntervalMs?: number;
  /** Items per page of the reconciliation sweep. Default 100. */
  sweepCount?: number;
  /** Stored rows within this many blocks of the provider's tip are checked for rollbacks. Default 2160 (the security parameter k). */
  rollbackWindowBlocks?: number;
  /** The rollback check retires nothing when more rows than this are missing from the listing at once, which points at a faulty listing. Default 10. */
  maxRollbackCandidates?: number;
  /** How often the rollback check runs. Default one hour; 0 disables it. */
  rollbackCheckIntervalMs?: number;
  /** A candidate for retirement must stay missing for this long, across two checks, before it is retired. Default 15 minutes. */
  rollbackConfirmMs?: number;
  /** Position lookups the rollback check may make per run for valid rows inside the window; the rest wait for the next run. Default 200. */
  maxPositionLookups?: number;
  /**
   * Judges stored verdicts again under the current rules; true once it has recorded that it is done. Set while the start-up
   * re-judge could not finish, it is retried each time the rollback check runs, until it returns true.
   */
  retryRejudge?: () => Promise<boolean>;
  now?: () => number;
  /** Called after a step that ingested or moved the cursor, so a restart resumes there. */
  saveCheckpoint?: (checkpoint: ProviderCheckpoint) => Promise<void>;
  log?: (msg: string, info?: Record<string, unknown>) => void;
  /** Receives conditions worth attention, such as a registration found out of chain order. Defaults to `log`. */
  warn?: (msg: string, info?: Record<string, unknown>) => void;
}

export interface StepResult {
  /** True when the follower is at the tip, so the next step can wait for the long poll interval. */
  atTip: boolean;
  /** Items the provider listed in this step (the raw count, whatever was dropped afterwards). */
  listed: number;
  ingested: number;
}

/**
 * Follows a provider's listing of transactions carrying a metadata label: one walk through history oldest
 * first (the backfill), then at the tip a probe of the newest few items per step.
 *
 * The tip walk stops at the first page whose items are all known, so a new transaction that a short rollback
 * lists below a re-included one is still found. Every listed item ends up either stored or remembered in process:
 * - items are ingested oldest first, so stored items normally form a prefix of the listing;
 * - an item whose metadata has no JSON rendering is ingested as an `unparsed` record, so it is stored;
 * - an item below startHeight is remembered, and the walk stops at it, because everything older is older still.
 * An older item the walk still misses (a page that shifted mid-walk, a short page) is picked up by the periodic
 * reconciliation sweep, which lists the whole label. Each transaction's position is fetched once, when the item
 * is first seen.
 */
export class Follower {
  private mode: 'start' | 'backfill' | 'tip' = 'start';
  private checkpoint: ProviderCheckpoint;
  private readonly remembered = new Set<string>();
  /** Only what the position lookup returned; the event is built from the listing that is being read. */
  private readonly positions = new Map<string, { blockHeight: number; slot: number; txHash: string; blockIndex?: number }>();
  private readonly tipCount: number;
  private readonly maxTipPages: number;
  private readonly reconcileIntervalMs: number;
  private readonly sweepCount: number;
  private readonly rollbackWindowBlocks: number;
  private readonly maxRollbackCandidates: number;
  private readonly maxPositionLookups: number;
  private readonly rollbackCheckIntervalMs: number;
  private readonly rollbackConfirmMs: number;
  private lastRollbackCheck: number | undefined;
  /** Rows that passed every guard once, by row id, with the time it first happened. Forgotten on restart, which only delays retirement. */
  private readonly pendingRetirements = new Map<string, number>();
  private checkRuns = 0;
  /** True while the re-judge of stored verdicts is unfinished and `retryRejudge` is set. */
  private rejudgePending: boolean;
  /** The last row the lazy block index fill looked at, so the next run goes on from there. */
  private indexCursor: { height: number; id: string } | undefined;
  /** Rows the index fill could not place, by row id, until the check run number after which they are tried again. */
  private readonly indexSkipUntil = new Map<string, number>();
  /** Where the next rollback check resumes through the window rows, when it cannot look up all of them. */
  private lookupOffset = 0;
  private readonly now: () => number;
  /** Set when the provider fails over between members; the follower then runs each poll and rollback check on one member at a time. */
  private readonly failover: FailoverProvider | undefined;
  /** The member that served the last poll; a cursor saved from another member's listing means nothing to this one. */
  private lastMember: string | undefined;
  /** The backfill cursor each member reached; a member resumes its own and never uses another's, because members cut pages differently. */
  private readonly memberCursors = new Map<string, number>();
  /** The member whose listing the current cursor counts pages of; none for a cursor restored from a saved checkpoint. */
  private cursorOwner: string | undefined;
  private lastReconcile: number | undefined;

  constructor(
    private readonly provider: ProviderClient,
    private readonly store: Store,
    private readonly options: FollowerOptions = {},
    checkpoint?: ProviderCheckpoint
  ) {
    this.checkpoint = { cursor: checkpoint?.cursor ?? 1, lastTxHash: checkpoint?.lastTxHash };
    this.rejudgePending = !!options.retryRejudge;
    this.tipCount = options.tipCount ?? 5;
    this.maxTipPages = options.maxTipPages ?? 20;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 3_600_000;
    this.sweepCount = options.sweepCount ?? 100;
    this.rollbackWindowBlocks = options.rollbackWindowBlocks ?? 2160;
    this.maxRollbackCandidates = options.maxRollbackCandidates ?? 10;
    this.maxPositionLookups = options.maxPositionLookups ?? 200;
    this.rollbackCheckIntervalMs = options.rollbackCheckIntervalMs ?? 3_600_000;
    this.rollbackConfirmMs = options.rollbackConfirmMs ?? 900_000;
    this.now = options.now ?? Date.now;
    const maybe = provider as Partial<FailoverProvider>;
    this.failover = typeof maybe.run === 'function' && typeof maybe.crossCheck === 'function' ? (provider as FailoverProvider) : undefined;
  }

  /** Runs `fn` on one provider member, repeating it on the next member when this one fails. Without failover it is just `fn`. */
  private onMember<T>(fn: (member: string) => Promise<T>, poll = false): Promise<T> {
    if (!this.failover) return fn('');
    return this.failover.run((member) => {
      if (poll) this.switchedTo(member);
      return fn(member);
    });
  }

  /**
   * Another member cuts pages differently, so each member keeps its own page cursor: it resumes where it stopped
   * (page 1 for a member that has not walked yet), and the walk is judged by stored hash, so a member that
   * restarts behind the stored frontier only re-reads known pages. Positions fetched through the previous member
   * are dropped.
   */
  private switchedTo(member: string) {
    if (this.lastMember !== undefined && member !== this.lastMember) {
      if (this.cursorOwner === this.lastMember) this.memberCursors.set(this.lastMember, this.checkpoint.cursor ?? 1);
      this.checkpoint = { ...this.checkpoint, cursor: this.memberCursors.get(member) ?? 1 };
      this.cursorOwner = member;
      this.positions.clear();
      this.options.log?.('provider member changed; resuming that member\'s own walk', { from: this.lastMember, to: member, cursor: this.checkpoint.cursor });
    }
    this.lastMember = member;
  }

  getMode() {
    return this.mode;
  }

  /**
   * One poll. The rollback check runs on its own schedule after it, also when the poll failed, so a tip walk
   * that cannot finish does not leave a reverted registration in service.
   */
  async step(): Promise<StepResult> {
    const starting = this.mode === 'start';
    try {
      return await this.onMember(() => this.poll(), true);
    } finally {
      if (!starting) await this.rollbackCheckIfDue();
    }
  }

  private async poll(): Promise<StepResult> {
    if (this.mode === 'start') {
      // A store that already holds the newest item is caught up: resume at the tip without walking history.
      const newest = await this.list(1, 'desc', this.tipCount, true);
      const known = await this.known(newest);
      const caughtUp = newest.length > 0 && known.has(newest[0].txHash);
      this.mode = caughtUp ? 'tip' : 'backfill';
      // The saved cursor is a hint from a run with possibly another page size or listing; the stored-hash
      // filter makes a walk from page 1 cheap, and it keeps the backfill in chain order.
      if (!caughtUp) {
        this.checkpoint = { ...this.checkpoint, cursor: 1 };
        this.cursorOwner = this.lastMember;
      }
      this.options.log?.('follower started', { mode: this.mode });
      if (caughtUp) return { atTip: true, listed: newest.length, ingested: 0 };
    }
    return this.mode === 'backfill' ? this.backfillStep() : this.tipStep();
  }

  /** Lists a page, letting a provider that loads payloads separately skip the ones already stored or remembered. */
  private async list(page: number, order: 'asc' | 'desc', count: number, payloadsUnneeded = false): Promise<LabelItem[]> {
    const items = await this.provider.listPage(page, order, count, async (hashes) => {
      if (payloadsUnneeded) return new Set(hashes);
      const stored = await this.store.getStoredTxHashes(hashes);
      for (const h of hashes) if (this.remembered.has(h)) stored.add(h);
      return stored;
    });
    // With another member to turn to, a listing that is empty while rows are stored is a failed member.
    if (this.failover && page === 1 && items.length === 0 && (await this.store.countInService()) > 0) {
      const err = new EmptyListingError(this.provider.name);
      this.failover.noteFailure(err);
      throw err;
    }
    return items;
  }

  private async known(items: LabelItem[]): Promise<Set<string>> {
    const stored = await this.store.getStoredTxHashes(items.map((i) => i.txHash));
    for (const item of items) if (this.remembered.has(item.txHash)) stored.add(item.txHash);
    return stored;
  }

  private belowStart(blockHeight: number): boolean {
    const start = this.options.startHeight;
    return !!start && blockHeight < start;
  }

  /** Builds the event for an item, fetching its position once; null when it is below startHeight (remembered as such). */
  private async toEvent(item: LabelItem): Promise<ProviderEvent | null> {
    let pos = this.positions.get(item.txHash);
    if (!pos) {
      pos =
        item.blockHeight !== undefined && item.slot !== undefined
          ? { txHash: item.txHash, blockHeight: item.blockHeight, slot: item.slot, blockIndex: item.blockIndex }
          : await this.provider.fetchTx(item.txHash);
      if (this.belowStart(pos.blockHeight)) {
        this.remembered.add(item.txHash);
        return null;
      }
      this.positions.set(item.txHash, pos);
    }
    return {
      txHash: pos.txHash,
      blockHeight: pos.blockHeight,
      slot: pos.slot,
      blockIndex: pos.blockIndex,
      provider: this.provider.name,
      metadataKey: item.metadataKey,
      payload: item.payload,
      observedAt: new Date().toISOString(),
      ...(item.payload === null ? { metadataUnavailable: true } : {}),
    };
  }

  private async ingest(events: ProviderEvent[]) {
    if (!events.length) return;
    try {
      // A transaction that was rolled back and is on chain again is not new: the registrations after it were
      // judged without it, so its scope is judged again from its position on.
      const back = await this.store.getRolledBackTxHashes(events.map((e) => e.txHash));
      const plain = events.filter((e) => !back.has(e.txHash));
      await ingestProviderEvents(plain, this.store);
      const byScope = new Map<string, ProviderEvent[]>();
      const scopeless: ProviderEvent[] = [];
      for (const e of events.filter((e) => back.has(e.txHash))) {
        const scopeId = scopeIdOfEvent(e);
        if (!scopeId) scopeless.push(e);
        else byScope.set(scopeId, [...(byScope.get(scopeId) ?? []), e]);
      }
      await ingestProviderEvents(scopeless, this.store);
      for (const [scopeId, additions] of byScope) {
        await applyScopeChange(this.store, { additions }, scopeId, { lookup: (h) => this.provider.fetchTx(h) });
        this.options.log?.('re-included registrations judged again', { scopeId, count: additions.length });
      }
    } finally {
      // Stored, or the step failed and the next one starts from a fresh listing.
      for (const e of events) this.positions.delete(e.txHash);
    }
  }

  private async save() {
    await this.options.saveCheckpoint?.(this.checkpoint);
  }

  private async backfillStep(): Promise<StepResult> {
    const pageSize = this.provider.getPageSize();
    const cursor = this.checkpoint.cursor ?? 1;
    const items = await this.list(cursor, 'asc', pageSize);
    const known = await this.known(items);
    const events: ProviderEvent[] = [];
    for (const item of items) {
      if (known.has(item.txHash)) continue;
      const event = await this.toEvent(item);
      if (event) events.push(event);
    }
    await this.ingest(events);

    // Fullness comes from the raw count: dropped items must not make a full page look partial.
    const pageFull = items.length >= pageSize;
    this.checkpoint = {
      cursor: pageFull ? cursor + 1 : cursor,
      lastTxHash: items.length ? items[items.length - 1].txHash : this.checkpoint.lastTxHash,
    };
    if (!pageFull) {
      this.mode = 'tip';
      this.lastReconcile = this.now(); // the backfill just listed everything
    }
    if (items.length || events.length) await this.save();
    this.options.log?.('backfill page', { page: cursor, listed: items.length, ingested: events.length, pageFull });
    return { atTip: !pageFull, listed: items.length, ingested: events.length };
  }

  private async tipStep(): Promise<StepResult> {
    const collected: ProviderEvent[] = [];
    const added: string[] = [];
    const seen = new Set<string>();
    let listed = 0;
    try {
      for (let page = 1; ; page++) {
        if (page > this.maxTipPages) {
          // Far behind: let the backfill ingest in chain order instead of the newest items first.
          this.options.log?.('tip walk reached its page bound; backfilling', { pages: this.maxTipPages });
          this.mode = 'backfill';
          this.checkpoint = { ...this.checkpoint, cursor: 1 };
          this.cursorOwner = this.lastMember;
          return { atTip: false, listed, ingested: 0 };
        }
        const items = await this.list(page, 'desc', this.tipCount);
        listed += items.length;
        if (!items.length) break;
        const known = await this.known(items);
        if (items.every((i) => known.has(i.txHash))) break;
        let belowStart = false;
        for (const item of items) {
          if (known.has(item.txHash)) continue;
          // A registration that landed mid-walk shifts later pages by one; the repeat is not new.
          if (seen.has(item.txHash)) continue;
          seen.add(item.txHash);
          const had = this.positions.has(item.txHash);
          const event = await this.toEvent(item);
          if (!had && event) added.push(item.txHash);
          if (!event) belowStart = true;
          else collected.push(event);
        }
        // Everything older than an item below startHeight is below it too.
        if (belowStart) break;
      }
    } catch (err) {
      for (const h of added) this.positions.delete(h);
      throw err;
    }
    if (collected.length) {
      collected.reverse();
      await this.ingest(collected);
      this.checkpoint = { cursor: this.checkpoint.cursor, lastTxHash: collected[collected.length - 1].txHash };
      await this.save();
      this.options.log?.('tip registrations ingested', { count: collected.length });
    }
    const swept = await this.reconcileIfDue();
    return { atTip: true, listed, ingested: collected.length + swept };
  }

  /** A failing sweep is logged and retried at the next interval; it never fails the poll, so new registrations still arrive. */
  private async reconcileIfDue(): Promise<number> {
    const due =
      this.reconcileIntervalMs > 0 &&
      (this.lastReconcile === undefined || this.now() - this.lastReconcile >= this.reconcileIntervalMs);
    if (!due) return 0;
    this.lastReconcile = this.now();
    try {
      return await this.reconcile();
    } catch (err) {
      this.failover?.noteFailure(err);
      (this.options.warn ?? this.options.log)?.('reconciliation sweep failed; retrying at the next interval', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /**
   * Lists the whole label oldest first and ingests any transaction not yet stored or remembered. Such a
   * transaction was missed by the tip walk, so it is ingested out of chain order; sequence rules that depend
   * on order are not re-evaluated, except for a transaction that was rolled back and is listed again, whose
   * scope is judged again.
   */
  private async reconcile(): Promise<number> {
    const warn = this.options.warn ?? this.options.log;
    const missed: { event: ProviderEvent; index: number }[] = [];
    let lastKnown = -1;
    let index = 0;
    try {
      for (let page = 1; ; page++) {
        const items = await this.list(page, 'asc', this.sweepCount);
        if (!items.length) break;
        const known = await this.known(items);
        for (const item of items) {
          if (known.has(item.txHash)) lastKnown = index;
          else {
            try {
              const event = await this.toEvent(item);
              if (event) missed.push({ event, index });
            } catch (err) {
              // Listed, yet the provider cannot place it: leave it for a later sweep rather than abort this one.
              if (!(err instanceof TxNotFoundError)) throw err;
              warn?.('a listed registration was not found by the position lookup; skipping it', { txHash: item.txHash });
            }
          }
          index++;
        }
        if (items.length < this.sweepCount) break;
      }
    } catch (err) {
      for (const m of missed) this.positions.delete(m.event.txHash);
      throw err;
    }
    if (!missed.length) return 0;
    // One that is older than something already stored was missed by the tip walk and is ingested out of chain
    // order; one newer than everything stored is simply new and is ingested in order.
    const outOfOrder = missed.filter((m) => m.index < lastKnown).map((m) => m.event.txHash);
    if (outOfOrder.length) {
      warn?.('reconciliation found registrations older than stored ones; ingesting them out of chain order', {
        count: outOfOrder.length,
        txHashes: outOfOrder,
      });
    }
    if (outOfOrder.length < missed.length) {
      this.options.log?.('reconciliation found registrations newer than everything stored', { count: missed.length - outOfOrder.length });
    }
    await this.ingest(missed.map((m) => m.event));
    return missed.length;
  }

  /** A failing check is logged and retried at the next interval. */
  private async rollbackCheckIfDue(): Promise<void> {
    if (this.rollbackCheckIntervalMs <= 0) return;
    const sinceLast = this.lastRollbackCheck === undefined ? Infinity : this.now() - this.lastRollbackCheck;
    // A candidate waiting for its second look is checked again at the first poll after the confirmation delay. With
    // several members, once a check has run since that delay passed, a candidate that is still pending is waiting for
    // another member, not for time, and the normal interval applies.
    const pending = [...this.pendingRetirements.values()];
    const last = this.lastRollbackCheck ?? -Infinity;
    const confirming = this.failover
      ? pending.some((first) => first + this.rollbackConfirmMs > last && this.now() >= first + this.rollbackConfirmMs)
      : pending.length > 0 && sinceLast >= this.rollbackConfirmMs;
    if (sinceLast < this.rollbackCheckIntervalMs && !confirming) return;
    const startedAt = this.now();
    this.lastRollbackCheck = startedAt;
    await this.retryRejudgeIfPending();
    try {
      await this.onMember((member) => this.rollbackAttempt(startedAt, member));
    } catch (err) {
      (this.options.warn ?? this.options.log)?.('rollback check failed; retrying at the next interval', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Runs the pending re-judge of stored verdicts on the rollback check's schedule; a failure is logged and tried again at the next check. */
  private async retryRejudgeIfPending(): Promise<void> {
    if (!this.rejudgePending || !this.options.retryRejudge) return;
    try {
      const retry = this.options.retryRejudge;
      this.rejudgePending = !(await this.onMember(() => retry()));
    } catch (err) {
      (this.options.warn ?? this.options.log)?.('judging stored verdicts again failed; retrying at the next rollback check', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * One attempt of the rollback check. An attempt that fails and is repeated on another member leaves no trace: the
   * counters that rotate the lookups and the index fill, and the first sightings, are put back.
   */
  private async rollbackAttempt(startedAt: number, member: string): Promise<void> {
    if (!this.failover) return this.rollbackCheck(startedAt);
    this.options.log?.('rollback check', { member });
    const before = {
      checkRuns: this.checkRuns,
      lookupOffset: this.lookupOffset,
      indexCursor: this.indexCursor,
      skip: new Map(this.indexSkipUntil),
      pending: new Map(this.pendingRetirements),
    };
    try {
      await this.rollbackCheck(startedAt);
    } catch (err) {
      this.checkRuns = before.checkRuns;
      this.lookupOffset = before.lookupOffset;
      this.indexCursor = before.indexCursor;
      this.indexSkipUntil.clear();
      for (const [k, v] of before.skip) this.indexSkipUntil.set(k, v);
      this.pendingRetirements.clear();
      for (const [k, v] of before.pending) this.pendingRetirements.set(k, v);
      throw err;
    }
  }

  /**
   * Looks for stored registrations whose transaction has left the chain, and for ones that moved.
   *
   * The window is measured from the provider's tip, never from what is stored, so a provider that has lost its
   * data cannot make the window slide back over history. The listing is read newest first, only as deep as the
   * window, and counts for nothing unless it plausibly shows the chain: it must not be empty while rows are
   * stored, and it must show all but a few of the stored rows inside the window. A row the listing did not show
   * is a candidate, and the provider has the last word: a "not found" answer retires it only when its block is
   * well behind the tip and a lookup of a listed row has just worked; a position means the listing glitched
   * and the row stays. Rows outside the window are never retired.
   *
   * Valid rows inside the window have their position refreshed (a transaction re-included in another block
   * keeps its hash), at most `maxPositionLookups` per run, and rows stored without a block index are asked for
   * it, at most 50 per run. A change in one scope never stops the others.
   */
  private async rollbackCheck(startedAt: number): Promise<void> {
    const warn = this.options.warn ?? this.options.log;
    const inService = await this.store.countInService();
    if (!inService) return;
    this.checkRuns++;
    const tip = await this.provider.getTip();
    const nominalFloor = tip.height - this.rollbackWindowBlocks;
    // With no stored row inside the window there is nothing to judge, and the listing is not walked.
    const anyInWindow = (await this.store.getCertificatesFromHeight(nominalFloor)).length > 0;
    const { listed, floor } = anyInWindow ? await this.listNewestWindow(nominalFloor, warn) : { listed: new Set<string>(), floor: nominalFloor };
    const windowRows = await this.store.getCertificatesFromHeight(floor);
    if (anyInWindow && listed.size === 0) {
      warn?.('the provider listed no registrations although some are stored; retiring none', { stored: inService });
    }
    const candidates = windowRows.filter((r) => !listed.has(r.txHash));
    const retireAllowed = listed.size > 0 && candidates.length <= this.maxRollbackCandidates;
    if (listed.size > 0 && !retireAllowed) {
      warn?.('more registrations are missing from the listing than the candidate cap; retiring none', {
        candidates: candidates.length,
        cap: this.maxRollbackCandidates,
        txHashes: candidates.map((c) => c.txHash),
      });
    }

    const changes = new Map<string, ScopeChange>();
    const scopeless: { retire: string[]; moves: { row: CertificateRecord; to: TxPosition }[] } = { retire: [], moves: [] };
    const change = (scopeId: string) => {
      let c = changes.get(scopeId);
      if (!c) changes.set(scopeId, (c = { retire: new Set(), moves: new Map() }));
      return c;
    };
    const moved = (row: CertificateRecord, to: TxPosition) => {
      if (row.scopeId) change(row.scopeId).moves!.set(row.id, to);
      else scopeless.moves.push({ row, to });
    };
    const differs = (row: CertificateRecord, to: TxPosition) =>
      to.blockHeight !== row.blockHeight || to.slot !== row.slot || (to.blockIndex !== undefined && to.blockIndex !== row.blockIndex);

    // Rows to ask about, besides the candidates: valid rows in the window (a rotating share of them), and
    // rows that have no block index yet.
    const candidateIds = new Set(candidates.map((c) => c.id));
    const valid = windowRows.filter((r) => r.status === 'valid' && !candidateIds.has(r.id));
    const take = Math.min(this.maxPositionLookups, valid.length);
    const share = Array.from({ length: take }, (_, i) => valid[(this.lookupOffset + i) % valid.length]);
    this.lookupOffset = valid.length ? (this.lookupOffset + take) % valid.length : 0;
    const missing = await this.nextMissingIndexRows(candidateIds);
    const missingIds = new Set(missing.map((r) => r.id));
    const asked = new Map<string, CertificateRecord>();
    for (const r of [...share, ...missing]) asked.set(r.id, r);

    // Whether a lookup of a listed row worked in this run: the evidence that lookups against this provider are sound.
    let proven = false;
    for (const row of asked.values()) {
      let placed = false;
      try {
        const to = await this.provider.fetchTx(row.txHash);
        if (listed.has(row.txHash)) proven = true;
        placed = to.blockIndex !== undefined;
        if (differs(row, to)) moved(row, to);
      } catch (err) {
        if (err instanceof TxNotFoundError) {
          if (listed.has(row.txHash)) warn?.('a listed registration was not found by the position lookup; keeping it', { txHash: row.txHash });
        } else {
          this.failover?.noteFailure(err);
          warn?.('could not look up a stored registration; leaving it for the next run', {
            txHash: row.txHash,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (missingIds.has(row.id) && !placed) this.indexSkipUntil.set(row.id, this.checkRuns + INDEX_RETRY_RUNS);
    }
    if (retireAllowed && candidates.length && !proven) {
      // Show that lookups work against this provider, at the newest hash its listing returned (stored or not,
      // inside the window or not), before believing a "not found".
      try {
        await this.provider.fetchTx([...listed][0]);
        proven = true;
      } catch {
        // Lookups are not trustworthy this run.
      }
    }

    // Transactions the run's member lists and that are stored, at any height: another member's "not found" counts only
    // if it finds one of these. Read once, and only when a candidate needs it.
    let proofsRead: Promise<TxPosition[]> | undefined;
    const proofsOf = (): Promise<TxPosition[]> =>
      (proofsRead ??= (async () => {
        const rows = await this.store.getCertificatesByTxHashes([...listed].slice(-60)); // the deepest listed are the likeliest to be held elsewhere
        return rows
          .filter((r) => r.status !== 'rolled_back' && !candidateIds.has(r.id))
          .sort((a, b) => a.blockHeight - b.blockHeight)
          .slice(0, 3)
          .map((r) => ({ txHash: r.txHash, blockHeight: r.blockHeight, slot: r.slot, blockIndex: r.blockIndex }));
      })());
    /** Candidates that waited for lack of corroboration: still candidates, so still pending. */
    const waiting = new Set<string>();
    const ready = new Set<string>();
    if (retireAllowed) {
      for (const row of candidates) {
        try {
          const to = await this.provider.fetchTx(row.txHash);
          if (differs(row, to)) moved(row, to); // the listing glitched; the row stays
        } catch (err) {
          if (!(err instanceof TxNotFoundError)) {
            this.failover?.noteFailure(err);
            warn?.('could not look up a stored registration; leaving it for the next run', {
              txHash: row.txHash,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
          // The tip must be well past the row, and a lookup of a listed row must have worked in this check, which
          // shows that lookups against this provider answer. The two confirmations, far enough apart that one
          // lagging backend cannot answer both, cover a backend that is behind the one the tip came from.
          const deepEnough = tip.height >= row.blockHeight + MIN_BLOCKS_BEHIND_TIP && tip.slot >= row.slot + MIN_SLOTS_BEHIND_TIP;
          if (!deepEnough || !proven) {
            warn?.('a stored registration is not found, but there is not enough evidence or depth to retire it', { txHash: row.txHash });
            continue;
          }
          if (this.failover) {
            // The run's member is not the only one that may say so: with other members configured, one of them must agree.
            const other = await this.failover.crossCheck(
              row.txHash,
              (t) => t.height >= row.blockHeight + MIN_BLOCKS_BEHIND_TIP && t.slot >= row.slot + MIN_SLOTS_BEHIND_TIP,
              await proofsOf()
            );
            if (other.found) {
              warn?.('a stored registration is not found by one provider but another has it; keeping it', { txHash: row.txHash, provider: other.found.provider });
              if (differs(row, other.found.position)) moved(row, other.found.position);
              continue;
            }
            if (!other.corroborated) {
              waiting.add(row.id);
              warn?.('a stored registration is not found, and no other provider confirms it; retirement waits', { txHash: row.txHash });
              continue;
            }
          }
          ready.add(row.id);
          const first = this.pendingRetirements.get(row.id);
          if (first === undefined) {
            this.pendingRetirements.set(row.id, startedAt);
            warn?.('a stored registration is not on chain; it is retired if it is still missing at the next check', { txHash: row.txHash });
          } else if (startedAt - first >= this.rollbackConfirmMs) {
            if (row.scopeId) change(row.scopeId).retire!.add(row.id);
            else scopeless.retire.push(row.id);
          }
        }
      }
    }
    for (const id of [...this.pendingRetirements.keys()]) if (!ready.has(id) && !waiting.has(id)) this.pendingRetirements.delete(id);

    const retired: string[] = [];
    let rejudged = 0;
    if (scopeless.retire.length) {
      await this.store.markRolledBack(scopeless.retire);
      retired.push(...scopeless.retire);
      for (const id of scopeless.retire) this.pendingRetirements.delete(id);
    }
    for (const m of scopeless.moves) await this.store.updatePosition(m.row.id, m.to.blockHeight, m.to.slot, m.to.blockIndex ?? m.row.blockIndex);
    for (const [scopeId, c] of changes) {
      try {
        const result = await applyScopeChange(this.store, c, scopeId, {
          lookup: (h) => this.provider.fetchTx(h),
        });
        retired.push(...(c.retire ?? []));
        for (const id of c.retire ?? []) this.pendingRetirements.delete(id);
        rejudged += result.rejudged;
      } catch (err) {
        // `applyScopeChange` answers its own position lookups and swallows their failures, so what reaches here is a
        // store error: it says nothing about the provider, and the scope is tried again at the next run.
        warn?.('could not apply a rollback change to a scope; it stays as it was until the next run', {
          scopeId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (retired.length) warn?.('registrations are no longer on chain and were taken out of service', { count: retired.length, ids: retired });
    if (changes.size || scopeless.moves.length) {
      this.options.log?.('rollback check applied', { retired: retired.length, rejudged, moved: scopeless.moves.length });
    }
  }

  /** Rows without a block index, from where the last run stopped, leaving out those that recently could not be placed. */
  private async nextMissingIndexRows(exclude: Set<string>): Promise<CertificateRecord[]> {
    const all = (await this.store.getRowsMissingBlockIndex(5000))
      .filter((r) => !exclude.has(r.id) && (this.indexSkipUntil.get(r.id) ?? 0) <= this.checkRuns)
      .sort((a, b) => a.blockHeight - b.blockHeight || (a.id < b.id ? -1 : 1));
    const cursor = this.indexCursor;
    const after = cursor ? all.filter((r) => r.blockHeight > cursor.height || (r.blockHeight === cursor.height && r.id > cursor.id)) : all;
    const picked = [...after, ...all.filter((r) => !after.includes(r))].slice(0, INDEX_LOOKUPS_PER_RUN);
    if (picked.length) this.indexCursor = { height: picked[picked.length - 1].blockHeight, id: picked[picked.length - 1].id };
    for (const [id, until] of this.indexSkipUntil) if (until <= this.checkRuns) this.indexSkipUntil.delete(id);
    return picked;
  }

  /**
   * Hashes of the registrations the provider lists, newest first, down to the window boundary: it stops at a
   * page whose items are all stored (or remembered) and below `floor`, or at the end of the listing. When the
   * listing cannot go that deep (a page bound, or a provider's own scan limit) the deepest height reached
   * stands in for the floor in this run, so only rows above it are judged.
   */
  private async listNewestWindow(
    floor: number,
    warn?: (msg: string, info?: Record<string, unknown>) => void
  ): Promise<{ listed: Set<string>; floor: number }> {
    const listed = new Set<string>();
    let deepest: number | undefined;
    let stopped: string | undefined;
    for (let page = 1; page <= MAX_WINDOW_PAGES + 1; page++) {
      if (page > MAX_WINDOW_PAGES) {
        stopped = `the listing is deeper than ${MAX_WINDOW_PAGES} pages`;
        break;
      }
      let items: LabelItem[];
      try {
        items = await this.list(page, 'desc', this.sweepCount, true);
      } catch (err) {
        // A provider that refuses to scan this deep (Demeter answers 400 past 3000 items) has still shown the newest rows.
        if (page > 1 && (err as { status?: number })?.status === 400) {
          stopped = 'the provider refused a deeper page';
          break;
        }
        throw err;
      }
      for (const item of items) listed.add(item.txHash);
      if (items.length < this.sweepCount) return { listed, floor };
      const stored = new Map((await this.store.getCertificatesByTxHashes(items.map((i) => i.txHash))).map((r) => [r.txHash, r.blockHeight]));
      const heights = items.map((i) => i.blockHeight ?? stored.get(i.txHash));
      for (const height of heights) if (height !== undefined) deepest = Math.min(deepest ?? height, height);
      const allBelow = items.every((i, n) => (heights[n] !== undefined ? heights[n]! < floor : this.remembered.has(i.txHash)));
      if (allBelow) return { listed, floor };
    }
    if (deepest === undefined) throw new Error(`${stopped}, and no listed registration has a known height`);
    warn?.('the listing stopped before the rollback window; judging only the rows above the depth it reached', { reason: stopped, depth: deepest, floor });
    return { listed, floor: Math.max(floor, deepest + 1) };
  }
}
