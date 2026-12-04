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
 * The tip walk stops at the first transaction it already knows and assumes every older one is known too.
 * That holds because every listed item ends up either stored or remembered in process:
 * - items are ingested oldest first, so stored items always form a prefix of the listing;
 * - an item whose metadata has no JSON rendering is ingested as an `unparsed` record, so it is stored;
 * - an item below startHeight is remembered, and the walk stops at it, because everything older is older still.
 * Each transaction's position is fetched once, when the item is first seen.
 */
export class Follower {
  private mode: 'start' | 'backfill' | 'tip' = 'start';
  private checkpoint: ProviderCheckpoint;
  private readonly remembered = new Set<string>();
  /** Only what the position lookup returned; the event is built from the listing that is being read. */
  private readonly positions = new Map<string, { blockHeight: number; slot: number; txHash: string }>();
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
      const newest = await this.provider.listPage(1, 'desc', this.tipCount);
      const known = await this.known(newest);
      const caughtUp = newest.length > 0 && known.has(newest[0].txHash);
      this.mode = caughtUp ? 'tip' : 'backfill';
      this.options.log?.('follower started', { mode: this.mode });
      if (caughtUp) return { atTip: true, listed: newest.length, ingested: 0 };
    }
    return this.mode === 'backfill' ? this.backfillStep() : this.tipStep();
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
      pos = await this.provider.fetchTx(item.txHash);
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
    const items = await this.provider.listPage(cursor, 'asc', pageSize);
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
    let swept = 0;
    if (this.reconcileIntervalMs > 0 && (this.lastReconcile === undefined || this.now() - this.lastReconcile >= this.reconcileIntervalMs)) {
      swept = await this.reconcile();
      this.lastReconcile = this.now();
    }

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
          return { atTip: false, listed, ingested: swept };
        }
        const items = await this.provider.listPage(page, 'desc', this.tipCount);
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
    return { atTip: true, listed, ingested: collected.length + swept };
  }

  /**
   * Lists the whole label oldest first and ingests any transaction not yet stored or remembered. Such a
   * transaction was missed by the tip walk, so it is ingested out of chain order; sequence rules that depend
   * on order are not re-evaluated.
   */
  private async reconcile(): Promise<number> {
    let found = 0;
    for (let page = 1; ; page++) {
      const items = await this.provider.listPage(page, 'asc', this.sweepCount);
      if (!items.length) break;
      const known = await this.known(items);
      const events: ProviderEvent[] = [];
      for (const item of items) {
        if (known.has(item.txHash)) continue;
        const event = await this.toEvent(item);
        if (event) events.push(event);
      }
      if (events.length) {
        this.options.log?.('reconciliation found registrations the tip walk missed; ingesting them out of chain order', {
          count: events.length,
          txHashes: events.map((e) => e.txHash),
        });
        await this.ingest(events);
        found += events.length;
      }
      if (items.length < this.sweepCount) break;
    }
    return found;
  }
}
