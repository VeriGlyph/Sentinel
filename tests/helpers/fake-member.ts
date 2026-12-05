import { LabelItem, ProviderClient, SkipKnown, TipInfo, TxNotFoundError, TxPosition } from '../../src/providers/provider';

import { keyHash, policy } from './registrations';

export * from './registrations';

export interface Tx {
  hash: string;
  height: number;
  slot: number;
  index: number;
  payload: unknown;
}
export const START = 1_700_000_000_000;

/** One member's view of a chain; each can fail, lag, go blind or hang on its own. */
export class Member implements ProviderClient {
  calls: string[] = [];
  hidden = new Set<string>();
  failFetch: ((hash: string) => boolean) | undefined;
  failList: ((page: number) => boolean) | undefined;
  failTip = false;
  /** The tip request fails from this many requests on (counting from 1). */
  failTipFrom = Infinity;
  tipCalls = 0;
  /** Calls skipKnown as Koios does. */
  usesSkipKnown = false;
  /** Every lookup answers not found. */
  lookupsBlind = false;
  scriptFails: number[] = [];
  scriptCalls = 0;
  tipAhead = 100;
  /** Seconds the tip block is behind the clock. */
  lagSeconds = 0;
  /** What the member says about its chain's network magic; undefined when it has no such endpoint. */
  magic: number | undefined = undefined;
  /** The genesis request fails with this. */
  magicError: Error | undefined;
  magicCalls = 0;
  constructor(public readonly name: string, public chain: Tx[], private readonly pageSize: number, private readonly clock: () => number) {}
  getPageSize() {
    return this.pageSize;
  }
  async getTip(): Promise<TipInfo> {
    this.calls.push('tip');
    this.tipCalls++;
    if (this.failTip || this.tipCalls >= this.failTipFrom) throw Object.assign(new Error(`${this.name} tip failed`), { status: 500 });
    const top = Math.max(0, ...this.chain.map((t) => t.height)) + this.tipAhead;
    return { height: top, slot: top * 20, time: this.clock() / 1000 - this.lagSeconds };
  }
  async getNetworkMagic(): Promise<number | undefined> {
    this.magicCalls++;
    if (this.magicError) throw this.magicError;
    return this.magic;
  }
  async listPage(page: number, order: 'asc' | 'desc', count: number, skipKnown?: SkipKnown): Promise<LabelItem[]> {
    this.calls.push(`list:${order}:${page}`);
    if (this.failList?.(page)) throw Object.assign(new Error(`${this.name} list failed`), { status: 503 });
    let all = this.chain.filter((t) => !this.hidden.has(t.hash)).sort((a, b) => a.height - b.height || a.index - b.index);
    if (order === 'desc') all = [...all].reverse();
    const rows = all.slice((page - 1) * count, page * count);
    if (this.usesSkipKnown && skipKnown) await skipKnown(rows.map((r) => r.hash));
    return rows.map((t) => ({ txHash: t.hash, metadataKey: 867, payload: t.payload }));
  }
  async fetchTx(hash: string): Promise<TxPosition> {
    this.calls.push(`tx:${hash.slice(-2)}`);
    if (this.failFetch?.(hash)) throw Object.assign(new Error(`${this.name} lookup failed`), { status: 500 });
    const t = this.chain.find((c) => c.hash === hash);
    if (!t || this.lookupsBlind) throw new TxNotFoundError(hash);
    return { txHash: hash, blockHeight: t.height, slot: t.slot, blockIndex: t.index };
  }
  async fetchNativeScript(policyId: string): Promise<unknown | null> {
    this.scriptCalls++;
    if (this.scriptFails.includes(this.scriptCalls)) throw Object.assign(new Error(`${this.name} script endpoint 500`), { status: 500 });
    return policyId === policy ? { type: 'sig', keyHash } : null;
  }
}
