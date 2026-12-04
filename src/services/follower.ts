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
  private readonly positions = new Map<string, ProviderEvent>();
  private readonly tipCount: number;

  constructor(
    private readonly provider: ProviderClient,
    private readonly store: Store,
    private readonly options: FollowerOptions = {},
    checkpoint?: ProviderCheckpoint
  ) {
    this.checkpoint = { cursor: checkpoint?.cursor ?? 1, lastTxHash: checkpoint?.lastTxHash };
    this.tipCount = options.tipCount ?? 5;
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

  /** Fetches the position of an item once; null when it is below startHeight (and remembered as such). */
  private async toEvent(item: LabelItem): Promise<ProviderEvent | null> {
    let event = this.positions.get(item.txHash);
    if (!event) {
      const tx = await this.provider.fetchTx(item.txHash);
      if (this.belowStart(tx.blockHeight)) {
        this.remembered.add(item.txHash);
        return null;
      }
      event = {
        txHash: tx.txHash,
        blockHeight: tx.blockHeight,
        slot: tx.slot,
        provider: this.provider.name,
        metadataKey: item.metadataKey,
        payload: item.payload,
        observedAt: new Date().toISOString(),
        ...(item.payload === null ? { metadataUnavailable: true } : {}),
      };
      this.positions.set(item.txHash, event);
    }
    return event;
  }

  private async ingest(events: ProviderEvent[]) {
    if (!events.length) return;
    await ingestProviderEvents(events, this.store, { nativeScriptResolver: this.options.nativeScriptResolver });
    for (const e of events) this.positions.delete(e.txHash);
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
    if (!pageFull) this.mode = 'tip';
    if (items.length || events.length) await this.save();
    this.options.log?.('backfill page', { page: cursor, listed: items.length, ingested: events.length, pageFull });
    return { atTip: !pageFull, listed: items.length, ingested: events.length };
  }

  private async tipStep(): Promise<StepResult> {
    const collected: ProviderEvent[] = [];
    const seen = new Set<string>();
    let listed = 0;
    for (let page = 1; ; page++) {
      const items = await this.provider.listPage(page, 'desc', this.tipCount);
      listed += items.length;
      const known = await this.known(items);
      let stop = items.length < this.tipCount;
      for (const item of items) {
        if (known.has(item.txHash)) {
          stop = true;
          break;
        }
        // A registration that landed mid-walk shifts later pages by one; the repeat is not new.
        if (seen.has(item.txHash)) continue;
        seen.add(item.txHash);
        const event = await this.toEvent(item);
        if (!event) {
          stop = true;
          break;
        }
        collected.push(event);
      }
      if (stop) break;
    }
    if (collected.length) {
      collected.reverse();
      await this.ingest(collected);
      this.checkpoint = { cursor: this.checkpoint.cursor, lastTxHash: collected[collected.length - 1].txHash };
      await this.save();
      this.options.log?.('tip registrations ingested', { count: collected.length });
    }
    return { atTip: true, listed, ingested: collected.length };
  }
}
