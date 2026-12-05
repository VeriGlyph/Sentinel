import { LabelItem, ProviderClient, SkipKnown, TipInfo, TxNotFoundError, TxPosition } from './provider';

type SupportedNetwork = 'mainnet' | 'preprod' | 'preview';

/** Rows Koios serves per request at most (public Koios silently caps a larger limit). */
const LISTING_ROWS = 1000;

/** Largest page the provider asks for: a listing request also reads one row of lookahead and one of lookbehind, which must fit in 1000. */
export const MAX_PAGE_SIZE = LISTING_ROWS - 2;

/** Split blocks whose resolved in-block order is kept in process. */
const SPLIT_CACHE_LIMIT = 64;

/** Hashes per POST: public Koios rejects request bodies over 5120 bytes with a 413, and 50 hashes fit. */
const POST_CHUNK = 50;
const REQUEST_TIMEOUT_MS = 30_000;
/** Koios bans a client for 60 seconds after a 429. */
const RATE_LIMIT_BACKOFF_MS = 60_000;

export interface KoiosConfig {
  network: SupportedNetwork;
  metadataKey: number;
  /** Optional; sent as a bearer token. */
  apiKey?: string;
  /** Replaces the per-network base URL (for example a self-hosted Koios). */
  baseUrl?: string;
  pageSize?: number;
  rateLimitPerSecond?: number;
  /** How long requests wait after a 429. Defaults to 60 seconds. */
  rateLimitBackoffMs?: number;
  /** Receives the warning when the configured page size is clamped. Defaults to console.warn. */
  warn?: (message: string) => void;
}

/** tx_by_metalabel row. */
interface KoiosLabelRow {
  tx_hash: string;
  block_hash?: string;
  block_height: number;
  absolute_slot: number;
}

/** tx_metadata row; `metadata` maps label to the db-sync JSON rendering, and is null without metadata. */
interface KoiosMetadataRow {
  tx_hash: string;
  metadata: Record<string, unknown> | null;
}

/** The fields of a tx_info row that are used. */
interface KoiosTxInfoRow {
  tx_hash: string;
  block_height: number;
  absolute_slot: number;
  tx_block_index: number;
}

/** script_info row; `value` is the cardano-cli JSON of a native script. */
interface KoiosScriptRow {
  script_hash: string;
  type: string;
  value: unknown;
}

const NETWORK_BASE: Record<SupportedNetwork, string> = {
  mainnet: 'https://api.koios.rest/api/v1',
  preprod: 'https://preprod.koios.rest/api/v1',
  preview: 'https://preview.koios.rest/api/v1',
};

/** An answer that should hold a row but does not: the instance lags the one that listed it. Retry on the next poll. */
function lagError(what: string, txHash: string): Error {
  const err: any = new Error(`Koios ${what} has no row for ${txHash}; the instance may lag the listing, retrying later`);
  err.status = 503;
  return err;
}

/**
 * Koios provider (https://api.koios.rest, spec: koios-artifacts specs/results/koiosapi-*.yaml). Endpoints used:
 * - tx_by_metalabel (GET, `_label`, PostgREST `order`/`limit`/`offset`/`block_height=eq.`): the listing, with block
 *   height and slot.
 * - tx_metadata (POST `_tx_hashes`): db-sync's JSON rendering of the metadata, keyed by label, batched per page.
 * - tx_info (POST `_tx_hashes`): `tx_block_index`, the position of a transaction in its block, and fetchTx.
 * - tip (GET): the newest block's height and slot.
 * - script_info (POST `_script_hashes`): native scripts as cardano-cli JSON.
 * Every POST carries at most 50 hashes, because public Koios rejects bodies over 5120 bytes.
 *
 * Chain order: tx_by_metalabel has no in-block index, so the listing is fetched ordered by (block_height, tx_hash),
 * which pages stably, and each page is then put into (block_height, block index) order:
 * - transactions that share a block within the page are sorted by `tx_block_index` from tx_info, when one of them
 *   is new to the caller;
 * - a block that a page boundary splits is fetched whole (`block_height=eq.H`), sorted, and cut to the positions
 *   that fall in this page, so that the pages together list (height, index) order in both directions. The page is
 *   read with one row of lookahead and lookbehind to see a split; the sort is applied whether or not a member is new,
 *   because the neighbouring page must agree on which transactions it holds.
 * An answer that lacks a row for a listed transaction (a lagging instance, a rollback between two requests) fails
 * the call so that the next poll retries, instead of storing the transaction without metadata.
 */
export class KoiosProvider implements ProviderClient {
  public readonly name = 'koios';
  private readonly config: Required<Omit<KoiosConfig, 'warn' | 'apiKey' | 'baseUrl' | 'rateLimitBackoffMs'>> & { apiKey?: string };
  private readonly baseUrl: string;
  private readonly delayMs: number;
  private readonly backoffMs: number;
  private blockedUntil = 0;
  /** In-block order of split blocks by block hash; a block's label-867 transactions never change for a given hash, and a rollback changes it. */
  private readonly splitBlocks = new Map<string, { whole: KoiosLabelRow[]; index: Map<string, number> }>();

  constructor(config: KoiosConfig) {
    if (config.pageSize !== undefined && config.pageSize > MAX_PAGE_SIZE) {
      (config.warn ?? console.warn)(`Koios page size ${config.pageSize} exceeds the maximum of ${MAX_PAGE_SIZE}; using ${MAX_PAGE_SIZE} (KOIOS_PAGE_SIZE)`);
    }
    this.config = {
      network: config.network,
      metadataKey: config.metadataKey,
      apiKey: config.apiKey || undefined,
      pageSize: Math.min(config.pageSize ?? 50, MAX_PAGE_SIZE),
      rateLimitPerSecond: config.rateLimitPerSecond ?? 5,
    };
    this.baseUrl = (config.baseUrl || NETWORK_BASE[config.network]).replace(/\/+$/, '');
    this.delayMs = Math.ceil(1000 / this.config.rateLimitPerSecond);
    this.backoffMs = config.rateLimitBackoffMs ?? RATE_LIMIT_BACKOFF_MS;
  }

  getPageSize(): number {
    return this.config.pageSize;
  }

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const wait = this.blockedUntil - Date.now();
    if (wait > 0) await this.sleep(wait);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await this.sleep(this.delayMs);
    if (!res.ok) {
      if (res.status === 429) this.blockedUntil = Date.now() + this.backoffMs;
      const text = await res.text();
      const err: any = new Error(`Koios error ${res.status}: ${text}`);
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as T;
  }

  private async requestArray<T>(path: string, body?: unknown): Promise<T[]> {
    const rows = await this.request<unknown>(path, body);
    if (!Array.isArray(rows)) throw new Error(`Koios answered ${path.split('?')[0]} with something other than an array`);
    return rows as T[];
  }

  /** POSTs `{[key]: chunk}` for each chunk of at most POST_CHUNK hashes and joins the answers. */
  private async postChunked<T>(path: string, key: string, hashes: string[], extra: object = {}): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < hashes.length; i += POST_CHUNK) {
      out.push(...(await this.requestArray<T>(path, { [key]: hashes.slice(i, i + POST_CHUNK), ...extra })));
    }
    return out;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** tx_block_index for every given hash, asking only for those not in `cache`; a missing row fails the call. */
  private async blockIndexes(hashes: string[], cache: Map<string, number>): Promise<Map<string, number>> {
    const missing = hashes.filter((h) => !cache.has(h.toLowerCase()));
    if (missing.length) {
      const info = await this.postChunked<KoiosTxInfoRow>('/tx_info', '_tx_hashes', missing, TX_INFO_LEAN);
      for (const i of info) cache.set(i.tx_hash.toLowerCase(), i.tx_block_index);
      for (const h of missing) if (!cache.has(h.toLowerCase())) throw lagError('tx_info', h);
    }
    return cache;
  }

  /** The network magic of the chain this API serves (genesis), to tell a base URL on another network. */
  async getNetworkMagic(): Promise<number | undefined> {
    const rows = await this.requestArray<{ networkmagic?: string | number }>('/genesis');
    const magic = Number(rows[0]?.networkmagic);
    return Number.isFinite(magic) ? magic : undefined;
  }

  async getTip(): Promise<TipInfo> {
    const rows = await this.requestArray<{ block_height?: number; block_no?: number; abs_slot: number; block_time?: number }>('/tip');
    const tip = rows[0];
    const height = tip?.block_height ?? tip?.block_no;
    if (height === undefined || tip.abs_slot === undefined) throw new Error('Koios /tip answered without a block height and slot');
    return { height, slot: tip.abs_slot, ...(typeof tip.block_time === 'number' ? { time: tip.block_time } : {}) };
  }

  async listPage(page: number, order: 'asc' | 'desc', count: number, skipKnown?: SkipKnown): Promise<LabelItem[]> {
    const dir = order === 'asc' ? 'asc' : 'desc';
    const offset = (Math.max(page, 1) - 1) * count;
    // One row before and one after the page show whether a boundary splits a block.
    const behind = offset > 0 ? 1 : 0;
    const raw = await this.requestArray<KoiosLabelRow>(
      `/tx_by_metalabel?_label=${this.config.metadataKey}&order=block_height.${dir},tx_hash.${dir}&limit=${count + behind + 1}&offset=${offset - behind}`
    );
    const rows = raw.slice(behind, behind + count);
    if (!rows.length) return [];
    const lookbehind = behind ? raw[0] : undefined;
    const lookahead = raw[behind + count];

    let known = skipKnown ? await skipKnown(rows.map((r) => r.tx_hash)) : new Set<string>();
    const indexes = new Map<string, number>();
    const ordered = await this.orderPage(rows, dir, offset, count, lookbehind, lookahead, known, indexes);

    // Members pulled in from the neighbouring page were not asked about yet.
    if (skipKnown) known = await skipKnown(ordered.map((r) => r.tx_hash));
    const fresh = ordered.filter((r) => !known.has(r.tx_hash));
    const payloads = new Map<string, unknown>();
    if (fresh.length) {
      await this.blockIndexes(fresh.map((r) => r.tx_hash), indexes);
      const meta = await this.postChunked<KoiosMetadataRow>('/tx_metadata', '_tx_hashes', fresh.map((r) => r.tx_hash));
      for (const m of meta) {
        // A row with no label-867 entry is db-sync's NULL rendering: a real null payload.
        payloads.set(m.tx_hash.toLowerCase(), m.metadata?.[String(this.config.metadataKey)] ?? null);
      }
      for (const r of fresh) if (!payloads.has(r.tx_hash.toLowerCase())) throw lagError('tx_metadata', r.tx_hash);
    }
    return ordered.map((r) => {
      const item: LabelItem = { txHash: r.tx_hash, metadataKey: this.config.metadataKey, payload: null, blockHeight: r.block_height, slot: r.absolute_slot };
      if (known.has(r.tx_hash)) item.skipped = true;
      else item.payload = payloads.get(r.tx_hash.toLowerCase()) ?? null;
      const blockIndex = indexes.get(r.tx_hash.toLowerCase());
      if (blockIndex !== undefined) item.blockIndex = blockIndex;
      return item;
    });
  }

  /** Puts a page of (block_height, tx_hash) rows into (block_height, block index) order; see the class comment. */
  private async orderPage(
    rows: KoiosLabelRow[],
    dir: 'asc' | 'desc',
    offset: number,
    count: number,
    lookbehind: KoiosLabelRow | undefined,
    lookahead: KoiosLabelRow | undefined,
    known: Set<string>,
    indexes: Map<string, number>
  ): Promise<KoiosLabelRow[]> {
    const groups: { rows: KoiosLabelRow[]; start: number }[] = [];
    rows.forEach((r, i) => {
      const last = groups[groups.length - 1];
      if (last && last.rows[0].block_height === r.block_height) last.rows.push(r);
      else groups.push({ rows: [r], start: i });
    });
    const sign = dir === 'asc' ? 1 : -1;
    const byHash = (a: KoiosLabelRow, b: KoiosLabelRow) => sign * (a.tx_hash < b.tx_hash ? -1 : a.tx_hash > b.tx_hash ? 1 : 0);
    const out: KoiosLabelRow[] = [];
    for (let g = 0; g < groups.length; g++) {
      const { rows: group, start } = groups[g];
      const height = group[0].block_height;
      const split =
        (g === 0 && lookbehind?.block_height === height) || (g === groups.length - 1 && lookahead?.block_height === height);
      const anyFresh = group.some((r) => !known.has(r.tx_hash));
      if (!split) {
        if (group.length > 1 && anyFresh) {
          const index = await this.blockIndexes(group.map((r) => r.tx_hash), indexes);
          group.sort((a, b) => sign * (index.get(a.tx_hash.toLowerCase())! - index.get(b.tx_hash.toLowerCase())!));
        }
        out.push(...group);
        continue;
      }
      // The block is cut by a page boundary: take it whole, order it, and keep the members whose position is on this page.
      const blockHash = group[0].block_hash;
      let cached = blockHash ? this.splitBlocks.get(blockHash) : undefined;
      if (!cached) {
        const fetched = await this.requestArray<KoiosLabelRow>(
          `/tx_by_metalabel?_label=${this.config.metadataKey}&block_height=eq.${height}&limit=${LISTING_ROWS}`
        );
        const index = await this.blockIndexes(fetched.map((r) => r.tx_hash), new Map());
        cached = { whole: fetched, index };
      }
      const whole = cached.whole;
      for (const [h, i] of cached.index) indexes.set(h, i);
      const index = cached.index;
      const byIndex = [...whole].sort((a, b) => sign * (index.get(a.tx_hash.toLowerCase())! - index.get(b.tx_hash.toLowerCase())!));
      const hashOrder = [...whole].sort(byHash);
      const firstAt = hashOrder.findIndex((r) => r.tx_hash === group[0].tx_hash);
      const consistent =
        firstAt >= 0 && group.every((r, i) => hashOrder[firstAt + i]?.tx_hash === r.tx_hash) && whole.length < LISTING_ROWS;
      if (!consistent) {
        if (blockHash) this.splitBlocks.delete(blockHash);
        throw lagError('block listing', group[0].tx_hash);
      }
      const groupStart = offset + start - firstAt;
      const mine = byIndex.filter((_, rank) => groupStart + rank >= offset && groupStart + rank < offset + count);
      if (mine.length !== group.length) throw lagError('block listing', group[0].tx_hash);
      if (blockHash && !this.splitBlocks.has(blockHash)) {
        this.splitBlocks.set(blockHash, cached);
        if (this.splitBlocks.size > SPLIT_CACHE_LIMIT) this.splitBlocks.delete(this.splitBlocks.keys().next().value as string);
      }
      out.push(...mine);
    }
    return out;
  }

  /** Always asks tx_info; a clean empty answer is TxNotFoundError, any failure stays a plain error. */
  async fetchTx(txHash: string): Promise<TxPosition> {
    const info = await this.requestArray<KoiosTxInfoRow>('/tx_info', { _tx_hashes: [txHash], ...TX_INFO_LEAN });
    const row = info.find((i) => i.tx_hash.toLowerCase() === txHash.toLowerCase());
    if (!row) throw new TxNotFoundError(txHash);
    return { txHash: row.tx_hash, blockHeight: row.block_height, slot: row.absolute_slot, blockIndex: row.tx_block_index };
  }

  /** The native script as cardano-cli JSON, or null when Koios has no such native script. */
  async fetchNativeScript(policyId: string): Promise<unknown | null> {
    const rows = await this.postChunked<KoiosScriptRow>('/script_info', '_script_hashes', [policyId]);
    const row = rows.find((r) => r.script_hash?.toLowerCase() === policyId.toLowerCase());
    if (!row || (row.type !== 'timelock' && row.type !== 'multisig')) return null;
    return row.value ?? null;
  }
}

/** tx_info flags that switch off the sections the provider does not read. */
const TX_INFO_LEAN = {
  _inputs: false,
  _metadata: false,
  _assets: false,
  _withdrawals: false,
  _certs: false,
  _scripts: false,
  _bytecode: false,
};
