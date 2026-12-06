import { CertificateRecord, CertificateStatus } from '../models/certificate';
import { ProviderEvent, TxPosition } from '../providers/provider';
import { ingestProviderEvents, scopeIdOfEvent, UNSERIALISABLE_PAYLOAD } from './certificate-ingestion';
import { InMemoryCertificateStore } from './certificate-service';
import { PgCertificateStore } from './db';

type Store = InMemoryCertificateStore | PgCertificateStore;

type Position = Pick<TxPosition, 'blockHeight' | 'slot' | 'blockIndex'>;

/** What changed in one scope since its rows were judged. */
export interface ScopeChange {
  /** Ids of rows whose transaction left the chain. They are taken out of service, not deleted. */
  retire?: Set<string>;
  /** New block position by row id, for rows whose transaction was re-included elsewhere. */
  moves?: Map<string, Position>;
  /** Registrations to add: a retired transaction that is on chain again. */
  additions?: ProviderEvent[];
  /** Judge every row of the scope again, not only those after the first place the change can matter. For a change in the rules. */
  all?: boolean;
}

/** A row whose status is the same after it was judged again but whose scope or errors are not. */
export interface RowAlteration {
  txHash: string;
  scopeFrom?: string;
  scopeTo?: string;
  errorsFrom?: string[];
  errorsTo?: string[];
}

/** A row whose verdict differs after it was judged again. `from` is undefined for an addition that had no row in the scope. */
export interface StatusChange {
  txHash: string;
  from?: CertificateStatus;
  to: CertificateStatus;
}

export interface ScopeChangeOptions {
  /** Asks the provider for a transaction's position, to learn the block index of rows that share a block. */
  lookup?: (txHash: string) => Promise<TxPosition>;
  /** Refuse to go on, before anything is written, when rows of the scope share a block and the lookup could not give all their indexes. */
  requireOrder?: boolean;
}

/** Rows of a scope share a block and the order inside it is not known, so the scope cannot be judged in chain order. */
export class BlockOrderUnknownError extends Error {
  constructor(public readonly scopeId: string, public readonly blockHeight: number) {
    super(`the order of the registrations of scope ${scopeId} inside block ${blockHeight} is not known`);
    this.name = 'BlockOrderUnknownError';
  }
}

interface Item {
  event: ProviderEvent;
  existing?: CertificateRecord;
}

/**
 * Rebuilds the event a row was ingested from, so the same ingestion code can judge it again. The payload is the JSON
 * as PostgreSQL `jsonb` stores it, with object keys in jsonb order. db-sync's `tx_metadata.json` is `jsonb` as well,
 * so payloads that came from Blockfrost.io and Koios already arrived in that order and judging them again is
 * faithful; a provider that builds its own JSON may order the keys differently.
 */
function eventOf(row: CertificateRecord, position: Position): ProviderEvent {
  return {
    txHash: row.txHash,
    blockHeight: position.blockHeight,
    slot: position.slot,
    blockIndex: position.blockIndex,
    provider: row.provider,
    metadataKey: row.metadataKey,
    payload: row.rawPayload,
    observedAt: row.observedAt,
    ...(row.rawPayload === null ? { metadataUnavailable: true } : {}),
  };
}

/** Stores differ on null and undefined for an absent value. */
const norm = <T>(v: T | null | undefined): T | null => v ?? null;

const isMarker = (row: CertificateRecord) => JSON.stringify(row.rawPayload) === JSON.stringify(UNSERIALISABLE_PAYLOAD);

/** A row that cannot be judged again: its payload was never stored, or the provider had none. It keeps its verdict. */
const isUnjudgeable = (row: CertificateRecord) => isMarker(row) || row.rawPayload === null || row.rawPayload === undefined;

/**
 * Chain order is (block height, index within the block). Where a block holds rows whose index is not all known,
 * the order inside that block is not known either, and the transaction hash stands in so that the order is at
 * least stable; `applyScopeChange` looks the indexes up before it relies on them.
 */
function comparator(events: ProviderEvent[]): (a: ProviderEvent, b: ProviderEvent) => number {
  const complete = new Map<number, boolean>();
  for (const e of events) complete.set(e.blockHeight, (complete.get(e.blockHeight) ?? true) && e.blockIndex !== undefined);
  return (a, b) =>
    a.blockHeight - b.blockHeight ||
    (complete.get(a.blockHeight) ? a.blockIndex! - b.blockIndex! : 0) ||
    (a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : 0);
}

/**
 * Applies a change to one scope and judges again every registration whose verdict can depend on it.
 *
 * A verdict depends on the highest valid nonce before it in chain order, so a registration that leaves the
 * chain, appears, or changes place changes the verdict of every later one in the scope. Those rows are deleted
 * and ingested again, oldest first, from their stored payloads with the ingestion code that judged them the
 * first time. Everything happens in one store transaction: the scope is either as it was or fully re-judged,
 * so a process that dies part way leaves nothing for the next sweep to heal except the change itself.
 */
export async function applyScopeChange(
  store: Store,
  change: ScopeChange,
  scopeId: string,
  options: ScopeChangeOptions = {}
): Promise<{ retired: number; rejudged: number; changed: StatusChange[]; altered: RowAlteration[] }> {
  const retire = change.retire ?? new Set<string>();
  const moves = change.moves ?? new Map<string, Position>();
  const additions = change.additions ?? [];

  // Rows that share a block with another and lack an index are asked about before anything is ordered.
  const learned = new Map<string, number>();
  if (options.lookup || options.requireOrder) {
    const rows = (await store.getScopeCertificates(scopeId)).filter((r) => r.status !== 'rolled_back' && !isUnjudgeable(r) && !retire.has(r.id));
    const placed = [
      ...rows.map((r) => ({ hash: r.txHash, height: moves.get(r.id)?.blockHeight ?? r.blockHeight, index: moves.get(r.id)?.blockIndex ?? r.blockIndex })),
      ...additions.map((e) => ({ hash: e.txHash, height: e.blockHeight, index: e.blockIndex })),
    ];
    const shared = (p: { height: number }) => placed.filter((q) => q.height === p.height).length >= 2;
    for (const p of placed) {
      if (p.index !== undefined || !options.lookup || !shared(p)) continue;
      try {
        const position = await options.lookup(p.hash);
        if (position.blockIndex !== undefined) learned.set(p.hash, position.blockIndex);
      } catch {
        // The order inside this block stays unknown; the hash order stands in.
      }
    }
    if (options.requireOrder) {
      const unknown = placed.find((p) => p.index === undefined && !learned.has(p.hash) && shared(p));
      if (unknown) throw new BlockOrderUnknownError(scopeId, unknown.height);
    }
  }

  return (store as any).withTransaction(async (tx: Store) => {
    const rows = (await tx.getScopeCertificates(scopeId)).filter((r) => r.status !== 'rolled_back');
    // A row whose payload was never stored cannot be judged again; it never counted for a nonce either.
    const unjudgeable = rows.filter(isUnjudgeable);
    const judgeable = rows.filter((r) => !isUnjudgeable(r));
    const live = judgeable.filter((r) => !retire.has(r.id));

    const oldEvent = (r: CertificateRecord) => eventOf(r, { blockHeight: r.blockHeight, slot: r.slot, blockIndex: r.blockIndex ?? (moves.has(r.id) ? undefined : learned.get(r.txHash)) });
    const newEvent = (r: CertificateRecord) => {
      const m = moves.get(r.id);
      return eventOf(r, m ? { ...m, blockIndex: m.blockIndex ?? learned.get(r.txHash) } : { blockHeight: r.blockHeight, slot: r.slot, blockIndex: r.blockIndex ?? learned.get(r.txHash) });
    };
    const withLearned = (e: ProviderEvent): ProviderEvent => ({ ...e, blockIndex: e.blockIndex ?? learned.get(e.txHash) });

    const beforeCompare = comparator(live.map(oldEvent));
    const before: Item[] = live.map((r) => ({ event: oldEvent(r), existing: r })).sort((a, b) => beforeCompare(a.event, b.event));
    const afterItems: Item[] = [
      ...live.map((r) => ({ event: newEvent(r), existing: r })),
      ...additions.map((event) => ({ event: withLearned(event) })),
    ];
    const afterCompare = comparator(afterItems.map((i) => i.event));
    const after = afterItems.sort((a, b) => afterCompare(a.event, b.event));

    // The first place in the new order that can have a different verdict.
    let start = after.length;
    for (const r of judgeable.filter((r) => retire.has(r.id))) {
      // Anything from the retired row's block on may have followed it.
      const at = after.findIndex((i) => i.event.blockHeight >= r.blockHeight);
      if (at >= 0) start = Math.min(start, at);
    }
    after.forEach((item, i) => {
      if (!item.existing) start = Math.min(start, i);
    });
    const kept = after.filter((i) => i.existing);
    for (let i = 0; i < kept.length; i++) {
      if (kept[i].existing!.id !== before[i].existing!.id) {
        start = Math.min(start, after.indexOf(kept[i]));
        break;
      }
    }

    if (change.all) start = 0;
    const changed: StatusChange[] = [];
    const altered: RowAlteration[] = [];
    const redo = after.slice(start);
    const redoIds = new Set(redo.filter((i) => i.existing).map((i) => i.existing!.id));

    await tx.markRolledBack(rows.filter((r) => retire.has(r.id)).map((r) => r.id));
    for (const row of [...unjudgeable, ...after.slice(0, start).map((i) => i.existing!)]) {
      if (redoIds.has(row.id)) continue;
      const to = moves.get(row.id);
      if (to && (to.blockHeight !== row.blockHeight || to.slot !== row.slot || to.blockIndex !== row.blockIndex)) {
        await tx.updatePosition(row.id, to.blockHeight, to.slot, to.blockIndex ?? row.blockIndex ?? learned.get(row.txHash));
      } else if (row.blockIndex === undefined && learned.has(row.txHash)) {
        await tx.setBlockIndex(row.id, learned.get(row.txHash)!);
      }
    }
    await tx.deleteCertificates([...redoIds]);
    // The ingestion code writes each row inside a savepoint, so a row the database refuses is rewritten as
    // invalid without aborting the transaction.
    if (redo.length) {
      const results = await ingestProviderEvents(redo.map((i) => i.event), tx);
      results.forEach((r, n) => {
        const was = redo[n].existing;
        if (was?.status !== r.record.status) {
          changed.push({ txHash: r.record.txHash, from: was?.status, to: r.record.status });
        } else if (was && (norm(was.scopeId) !== norm(r.record.scopeId) || JSON.stringify(norm(was.validationErrors)) !== JSON.stringify(norm(r.record.validationErrors)))) {
          altered.push({
            txHash: r.record.txHash,
            scopeFrom: was.scopeId ?? undefined,
            scopeTo: r.record.scopeId,
            errorsFrom: was.validationErrors ?? undefined,
            errorsTo: r.record.validationErrors,
          });
        }
      });
    }
    return { retired: retire.size, rejudged: redo.length, changed, altered };
  });
}

/**
 * The version of the validation rules. Raise it whenever a change to validation can alter a verdict that is
 * already stored; at the next start every scope is judged again from its stored payloads. History:
 *   1  a native script scope must have exactly three elements and carry its script as 1 to 64 byte chunks.
 */
export const RULES_VERSION = 2;

export interface RejudgeLog {
  info?: (msg: string, info?: Record<string, unknown>) => void;
  warn?: (msg: string, info?: Record<string, unknown>) => void;
}

export interface RejudgeOptions {
  log?: RejudgeLog;
  /** The rules version to apply; the code's by default. */
  version?: number;
  /**
   * Asks the provider for a transaction's position. It is used only for the scopes that have registrations in one
   * block whose indexes are not all stored; without it, or when it fails for one of them, such a scope is skipped.
   */
  lookup?: (txHash: string) => Promise<TxPosition>;
}

export interface RejudgeReport {
  /** True when the stored version was not lower than the code's and nothing was judged. */
  skipped: boolean;
  scopes: number;
  rows: number;
  /** Rows whose status changed. */
  changed: StatusChange[];
  /** Rows whose status is the same but whose scope or errors changed. */
  altered: RowAlteration[];
  failures: { scopeId?: string; txHash?: string; error: string }[];
  /** Scopes left as they were because the order of registrations inside a block could not be learned. */
  undecided: string[];
  /** The version recorded in the store at the end: the code's when every scope was judged, the earlier one otherwise. */
  recordedVersion: number;
}

/**
 * Judges every stored row again when the validation rules have changed since the rows were judged.
 *
 * Rows are ordered by their stored block height and index. Where a scope has two or more rows in one block and their
 * indexes are not all stored, the indexes are asked for through `lookup` (as the rollback check does); when there is no
 * lookup, or it fails for one of them, that scope is skipped and keeps its stored verdicts, and the version stays
 * unrecorded so that the re-judge is tried again. Each other scope is judged again in its own store transaction by
 * `applyScopeChange`, so one failing scope leaves itself as it was and does not stop the others. A row with no scope is
 * judged again on its own, or joins the scope its payload now names. Rows without a stored payload keep their verdict
 * and rolled back rows stay out of service. The version is recorded only when every unit was judged.
 *
 * A stored version above the code's means an older release is running over a newer database: the code's version is
 * recorded, with a warning and without judging anything, so that a later upgrade judges what the older code judged.
 */
export async function rejudgeIfRulesChanged(store: Store, options: RejudgeOptions = {}): Promise<RejudgeReport> {
  const log = options.log ?? {};
  const version = options.version ?? RULES_VERSION;
  const stored = await store.getRulesVersion();
  const report: RejudgeReport = { skipped: stored >= version, scopes: 0, rows: 0, changed: [], altered: [], failures: [], undecided: [], recordedVersion: stored };
  if (stored > version) {
    log.warn?.('the database was judged under newer validation rules than this release has; recording this release\'s version so that an upgrade judges again', {
      storedVersion: stored,
      rulesVersion: version,
    });
    await store.setRulesVersion(version);
    report.recordedVersion = version;
    return report;
  }
  if (report.skipped) return report;

  const fail = (what: { scopeId?: string; txHash?: string }, err: unknown) => {
    const error = err instanceof Error ? err.message : String(err);
    report.failures.push({ ...what, error });
    log.warn?.('could not judge a scope again; it keeps its earlier verdicts and is tried again at the next rollback check and at the next start', { ...what, error });
  };
  const note = (changes: StatusChange[]) => {
    for (const c of changes) {
      report.changed.push(c);
      log.warn?.('a stored verdict changed under the new validation rules', { txHash: c.txHash, from: c.from, to: c.to });
    }
  };
  const noteAltered = (rows: RowAlteration[]) => {
    for (const a of rows) {
      report.altered.push(a);
      log.info?.('a stored row changed its scope or errors under the new validation rules, its status is the same', a as unknown as Record<string, unknown>);
    }
  };

  // Scopeless rows that now name a scope join that scope's pass; the others are judged on their own.
  const additions = new Map<string, ProviderEvent[]>();
  const alone: CertificateRecord[] = [];
  const before = new Map<string, CertificateStatus>();
  for (const row of await store.getScopelessCertificates()) {
    if (isUnjudgeable(row)) continue;
    const event = eventOf(row, { blockHeight: row.blockHeight, slot: row.slot, blockIndex: row.blockIndex });
    const scopeId = scopeIdOfEvent(event);
    if (scopeId) {
      additions.set(scopeId, [...(additions.get(scopeId) ?? []), event]);
      before.set(row.txHash, row.status);
    } else alone.push(row);
  }

  const scopeIds = new Set([...(await store.getScopeIds()), ...additions.keys()]);
  for (const scopeId of [...scopeIds].sort()) {
    try {
      const result = await applyScopeChange(store, { all: true, additions: additions.get(scopeId) }, scopeId, { lookup: options.lookup, requireOrder: true });
      report.scopes++;
      report.rows += result.rejudged;
      const filled = result.changed.map((c) => (c.from === undefined ? { ...c, from: before.get(c.txHash) } : c));
      note(filled.filter((c) => c.from !== c.to));
      // A row that joined this scope without a change of status changed its scope.
      noteAltered([...result.altered, ...filled.filter((c) => c.from === c.to).map((c) => ({ txHash: c.txHash, scopeTo: scopeId }))]);
    } catch (err) {
      if (err instanceof BlockOrderUnknownError) {
        report.undecided.push(scopeId);
        log.warn?.('the order of registrations inside a block is not known for a scope; it keeps its stored verdicts and is judged again later', { scopeId, blockHeight: err.blockHeight });
      } else fail({ scopeId }, err);
    }
  }

  for (const row of alone) {
    try {
      const event = eventOf(row, { blockHeight: row.blockHeight, slot: row.slot, blockIndex: row.blockIndex });
      await (store as any).withTransaction(async (tx: Store) => {
        const [res] = await ingestProviderEvents([event], tx);
        report.rows++;
        if (res.record.status !== row.status) note([{ txHash: row.txHash, from: row.status, to: res.record.status }]);
        else if (
          norm(row.scopeId) !== norm(res.record.scopeId) ||
          JSON.stringify(norm(row.validationErrors)) !== JSON.stringify(norm(res.record.validationErrors))
        ) {
          noteAltered([{ txHash: row.txHash, scopeFrom: row.scopeId ?? undefined, scopeTo: res.record.scopeId, errorsFrom: row.validationErrors ?? undefined, errorsTo: res.record.validationErrors }]);
        }
      });
    } catch (err) {
      fail({ txHash: row.txHash }, err);
    }
  }

  const complete = report.failures.length === 0 && report.undecided.length === 0;
  if (complete) {
    await store.setRulesVersion(version);
    report.recordedVersion = version;
  }
  log.info?.('stored verdicts judged again under the current validation rules', {
    rulesVersion: version,
    previousVersion: stored,
    scopes: report.scopes,
    rows: report.rows,
    changed: report.changed.length,
    altered: report.altered.length,
    failed: report.failures.length,
    undecided: report.undecided.length,
    recorded: complete,
  });
  return report;
}
