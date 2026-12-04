import { CertificateRecord } from '../models/certificate';
import { ProviderEvent, TxPosition } from '../providers/provider';
import { ingestProviderEvents, NativeScriptResolver, SCRIPT_UNAVAILABLE, UNSERIALISABLE_PAYLOAD } from './certificate-ingestion';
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
}

export interface ScopeChangeOptions {
  nativeScriptResolver?: NativeScriptResolver;
  /** Asks the provider for a transaction's position, to learn the block index of rows that share a block. */
  lookup?: (txHash: string) => Promise<TxPosition>;
}

interface Item {
  event: ProviderEvent;
  existing?: CertificateRecord;
}

/** Rebuilds the event a row was ingested from, so the same ingestion code can judge it again. */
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

const isMarker = (row: CertificateRecord) => JSON.stringify(row.rawPayload) === JSON.stringify(UNSERIALISABLE_PAYLOAD);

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

/** A native script could not be fetched while a scope was judged again; the whole change is undone. */
export class ScriptUnavailableError extends Error {
  constructor(public readonly scopeId: string, public readonly txHash: string) {
    super(`the native script for scope ${scopeId} was unavailable while judging ${txHash} again`);
    this.name = 'ScriptUnavailableError';
  }
}

/** Answers a script lookup once per policy, so a scope with many registrations does not ask again for each. */
function memoised(resolver: NativeScriptResolver | undefined): NativeScriptResolver | undefined {
  if (!resolver) return undefined;
  const answers = new Map<string, Promise<unknown | null>>();
  return {
    fetchNativeScript(policyId: string) {
      let answer = answers.get(policyId);
      if (!answer) {
        answer = resolver.fetchNativeScript(policyId);
        answers.set(policyId, answer);
      }
      return answer;
    },
  };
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
): Promise<{ retired: number; rejudged: number }> {
  const retire = change.retire ?? new Set<string>();
  const moves = change.moves ?? new Map<string, Position>();
  const additions = change.additions ?? [];

  // Rows that share a block with another and lack an index are asked about before anything is ordered.
  const learned = new Map<string, number>();
  if (options.lookup) {
    const rows = (await store.getScopeCertificates(scopeId)).filter((r) => r.status !== 'rolled_back' && !isMarker(r) && !retire.has(r.id));
    const placed = [
      ...rows.map((r) => ({ hash: r.txHash, height: moves.get(r.id)?.blockHeight ?? r.blockHeight, index: moves.get(r.id)?.blockIndex ?? r.blockIndex })),
      ...additions.map((e) => ({ hash: e.txHash, height: e.blockHeight, index: e.blockIndex })),
    ];
    for (const p of placed) {
      if (p.index !== undefined) continue;
      if (placed.filter((q) => q.height === p.height).length < 2) continue;
      try {
        const position = await options.lookup(p.hash);
        if (position.blockIndex !== undefined) learned.set(p.hash, position.blockIndex);
      } catch {
        // The order inside this block stays unknown; the hash order stands in.
      }
    }
  }

  const resolver = memoised(options.nativeScriptResolver);

  return (store as any).withTransaction(async (tx: Store) => {
    const rows = (await tx.getScopeCertificates(scopeId)).filter((r) => r.status !== 'rolled_back');
    // A row whose payload was never stored cannot be judged again; it never counted for a nonce either.
    const unjudgeable = rows.filter(isMarker);
    const judgeable = rows.filter((r) => !isMarker(r));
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
      const results = await ingestProviderEvents(redo.map((i) => i.event), tx, { nativeScriptResolver: resolver });
      // A script that cannot be fetched now says nothing about a registration that already had a verdict: undo the
      // change rather than store a row that was valid as unparsed. A registration with no earlier verdict is stored
      // as first ingestion would store it.
      for (const [n, r] of results.entries()) {
        const was = redo[n].existing;
        if (r.record.status === 'unparsed' && r.record.validationErrors?.includes(SCRIPT_UNAVAILABLE) && was && was.status !== 'unparsed') {
          throw new ScriptUnavailableError(scopeId, r.record.txHash);
        }
      }
    }
    return { retired: retire.size, rejudged: redo.length };
  });
}
