import { LabelItem, ProviderCheckpoint, ProviderClient, ProviderEvent } from '../providers/provider';
import { ingestProviderEvents, NativeScriptResolver } from './certificate-ingestion';
import { InMemoryCertificateStore } from './certificate-service';
import { PgCertificateStore } from './db';

type Store = InMemoryCertificateStore | PgCertificateStore;

export interface FollowerOptions {
  /** Transactions below this block height are not ingested. Unset or 0 disables the filter. */
  startHeight?: number;
  /** How many items the tip probe asks for. Larger gaps are read with further pages of the same size. */
  tipCount?: number;
  nativeScriptResolver?: NativeScriptResolver;
  /** Pages the tip walk may read in one step before it hands over to the backfill. Default 20. */
  maxTipPages?: number;
  /** How often the whole label is re-listed oldest first to find registrations the tip walk missed. Default one hour; 0 disables. */
  reconcileIntervalMs?: number;
  /** Items per page of the reconciliation sweep. Default 100. */
  sweepCount?: number;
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
  private readonly now: () => number;
  private lastReconcile: number | undefined;

  constructor(
    private readonly provider: ProviderClient,
    private readonly store: Store,
    private readonly options: FollowerOptions = {},
    checkpoint?: ProviderCheckpoint
  ) {
    this.checkpoint = { cursor: checkpoint?.cursor ?? 1, lastTxHash: checkpoint?.lastTxHash };
    this.tipCount = options.tipCount ?? 5;
    this.maxTipPages = options.maxTipPages ?? 20;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 3_600_000;
    this.sweepCount = options.sweepCount ?? 100;
    this.now = options.now ?? Date.now;
  }

  getMode() {
    return this.mode;
  }

  async step(): Promise<StepResult> {
    if (this.mode === 'start') {
      // A store that already holds the newest item is caught up: resume at the tip without walking history.
      const newest = await this.list(1, 'desc', this.tipCount, true);
      const known = await this.known(newest);
      const caughtUp = newest.length > 0 && known.has(newest[0].txHash);
      this.mode = caughtUp ? 'tip' : 'backfill';
      // The saved cursor is a hint from a run with possibly another page size or listing; the stored-hash
      // filter makes a walk from page 1 cheap, and it keeps the backfill in chain order.
      if (!caughtUp) this.checkpoint = { ...this.checkpoint, cursor: 1 };
      this.options.log?.('follower started', { mode: this.mode });
      if (caughtUp) return { atTip: true, listed: newest.length, ingested: 0 };
    }
    return this.mode === 'backfill' ? this.backfillStep() : this.tipStep();
  }

  /** Lists a page, letting a provider that loads payloads separately skip the ones already stored or remembered. */
  private list(page: number, order: 'asc' | 'desc', count: number, payloadsUnneeded = false): Promise<LabelItem[]> {
    return this.provider.listPage(page, order, count, async (hashes) => {
      if (payloadsUnneeded) return new Set(hashes);
      const stored = await this.store.getStoredTxHashes(hashes);
      for (const h of hashes) if (this.remembered.has(h)) stored.add(h);
      return stored;
    });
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
      await ingestProviderEvents(events, this.store, { nativeScriptResolver: this.options.nativeScriptResolver });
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
      (this.options.warn ?? this.options.log)?.('reconciliation sweep failed; retrying at the next interval', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /**
   * Lists the whole label oldest first and ingests any transaction not yet stored or remembered. Such a
   * transaction was missed by the tip walk, so it is ingested out of chain order; sequence rules that depend
   * on order are not re-evaluated.
   */
  private async reconcile(): Promise<number> {
    const missed: { event: ProviderEvent; index: number }[] = [];
    let lastKnown = -1;
    let index = 0;
    for (let page = 1; ; page++) {
      const items = await this.list(page, 'asc', this.sweepCount);
      if (!items.length) break;
      const known = await this.known(items);
      for (const item of items) {
        if (known.has(item.txHash)) lastKnown = index;
        else {
          const event = await this.toEvent(item);
          if (event) missed.push({ event, index });
        }
        index++;
      }
      if (items.length < this.sweepCount) break;
    }
    if (!missed.length) return 0;
    // One that is older than something already stored was missed by the tip walk and is ingested out of chain
    // order; one newer than everything stored is simply new and is ingested in order.
    const outOfOrder = missed.filter((m) => m.index < lastKnown).map((m) => m.event.txHash);
    if (outOfOrder.length) {
      (this.options.warn ?? this.options.log)?.('reconciliation found registrations older than stored ones; ingesting them out of chain order', {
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
}
