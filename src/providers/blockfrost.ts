import { LabelItem, ProviderClient, TipInfo, TxNotFoundError, TxPosition } from './provider';

type SupportedNetwork = 'mainnet' | 'preprod' | 'preview';

/** Largest `count` Blockfrost accepts on a listing. */
export const MAX_PAGE_SIZE = 100;

/** A 429 is retried this many times before it is thrown. */
const MAX_429_RETRIES = 6;
/** Backoff after a 429 without Retry-After: 1 second, doubling, at most 16. */
const BACKOFF_START_MS = 1000;
const BACKOFF_CAP_MS = 16_000;
/** One call spends at most this long backing off, however long Retry-After asks; a wait that would pass it is not made and the 429 is thrown, so another member can take over. */
const TOTAL_BACKOFF_CAP_MS = 60_000;

/** A request that has not answered by then fails, so a hung connection cannot hold a poll (Koios uses the same). */
const REQUEST_TIMEOUT_MS = 30_000;

export interface BlockfrostConfig {
  /** Milliseconds before a request is abandoned. Default 30000. */
  requestTimeoutMs?: number;
  /** First wait after a 429 when the answer has no Retry-After; doubles up to 16 times this. Default 1000. */
  rateLimitBackoffMs?: number;
  /** Reported as the provider's name and recorded on stored rows. Demeter's Blockfrost-compatible API uses 'demeter'. Default 'blockfrost'. */
  name?: 'blockfrost' | 'demeter';
  /** Receives the warning when the configured page size is clamped. Defaults to console.warn. */
  warn?: (message: string) => void;
  projectId: string;
  /** Replaces the per-network base URL, for a Blockfrost-compatible API such as Demeter's. */
  baseUrl?: string;
  network: SupportedNetwork;
  metadataKey: number;
  pageSize?: number;
  rateLimitPerSecond?: number;
}

interface BlockfrostMetadataItem {
  tx_hash: string;
  label: string;
  json_metadata?: unknown;
  cbor_metadata?: string;
}

interface BlockfrostTx {
  hash: string;
  block: string;
  block_height: number;
  slot: number;
  index?: number;
}

const NETWORK_BASE: Record<SupportedNetwork, string> = {
  mainnet: 'https://cardano-mainnet.blockfrost.io/api/v0',
  preprod: 'https://cardano-preprod.blockfrost.io/api/v0',
  preview: 'https://cardano-preview.blockfrost.io/api/v0',
};

export class BlockfrostProvider implements ProviderClient {
  public readonly name: 'blockfrost' | 'demeter';
  private readonly config: Required<Omit<BlockfrostConfig, 'warn' | 'baseUrl' | 'name' | 'rateLimitBackoffMs' | 'requestTimeoutMs'>>;
  /** Words and setting names in messages: "Blockfrost" and BLOCKFROST_*, or "Demeter" and DEMETER_*. */
  private readonly label: string;
  private readonly prefix: string;
  private readonly delayMs: number;
  private readonly baseUrl: string;
  private readonly backoffMs: number;
  private readonly timeoutMs: number;

  constructor(config: BlockfrostConfig) {
    this.name = config.name ?? 'blockfrost';
    this.label = this.name === 'demeter' ? 'Demeter' : 'Blockfrost';
    this.prefix = this.name.toUpperCase();
    if (!config.projectId) {
      throw new Error(`${this.label} projectId required`);
    }
    if (config.pageSize !== undefined && config.pageSize > MAX_PAGE_SIZE) {
      (config.warn ?? console.warn)(`${this.label} page size ${config.pageSize} exceeds the maximum of ${MAX_PAGE_SIZE}; using ${MAX_PAGE_SIZE} (${this.prefix}_PAGE_SIZE)`);
    }
    this.config = {
      metadataKey: config.metadataKey,
      network: config.network,
      projectId: config.projectId,
      pageSize: Math.min(config.pageSize ?? 50, MAX_PAGE_SIZE),
      rateLimitPerSecond: config.rateLimitPerSecond ?? 10,
    };
    this.baseUrl = (config.baseUrl || NETWORK_BASE[config.network]).replace(/\/+$/, '');
    this.delayMs = Math.ceil(1000 / this.config.rateLimitPerSecond);
    this.backoffMs = config.rateLimitBackoffMs ?? BACKOFF_START_MS;
    this.timeoutMs = config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private async fetchJson<T>(url: string): Promise<T> {
    let spent = 0;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        headers: { project_id: this.config.projectId },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 429 && attempt < MAX_429_RETRIES) {
        // Honour Retry-After (seconds); otherwise back off exponentially. A wait that would pass the budget of the call is thrown instead.
        const header = Number(res.headers.get('retry-after'));
        const wait = Number.isFinite(header) && header > 0 ? header * 1000 : Math.min(this.backoffMs * 2 ** attempt, this.backoffMs * (BACKOFF_CAP_MS / BACKOFF_START_MS));
        if (spent + wait <= TOTAL_BACKOFF_CAP_MS) {
          spent += wait;
          await res.text();
          await this.sleep(wait);
          continue;
        }
      }
      if (!res.ok) {
        const body = await res.text();
        const hint = res.status === 400 && /scan limit/i.test(body) ? ` (the API limits page x count on a listing; lower ${this.prefix}_PAGE_SIZE or see the README on provider limits)` : '';
        const err: any = new Error(`${this.label} error ${res.status}: ${body}${hint}`);
        err.status = res.status;
        throw err;
      }
      return (await res.json()) as T;
    }
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async fetchTx(txHash: string): Promise<TxPosition> {
    const url = `${this.baseUrl}/txs/${txHash}`;
    let tx: BlockfrostTx;
    try {
      tx = await this.fetchJson<BlockfrostTx>(url);
    } catch (err: any) {
      if (err?.status === 404) throw new TxNotFoundError(txHash);
      throw err;
    }
    await this.sleep(this.delayMs);
    return { txHash: tx.hash, blockHeight: tx.block_height, slot: tx.slot, blockIndex: tx.index };
  }

  async listPage(page: number, order: 'asc' | 'desc', count: number): Promise<LabelItem[]> {
    const url = `${this.baseUrl}/metadata/txs/labels/${this.config.metadataKey}?order=${order}&page=${page}&count=${count}`;
    let items: BlockfrostMetadataItem[];
    try {
      items = await this.fetchJson<BlockfrostMetadataItem[]>(url);
    } catch (err: any) {
      // Blockfrost answers a page past the end with []; Demeter's compatible API answers 404. On page 1 a 404 means
      // a wrong base URL or network, which must fail loudly rather than list nothing.
      if (err?.status !== 404 || page <= 1) throw err;
      items = [];
    }
    await this.sleep(this.delayMs);
    return items.map((item) => ({
      txHash: item.tx_hash,
      metadataKey: Number(item.label ?? this.config.metadataKey) || this.config.metadataKey,
      payload: item.json_metadata ?? null,
    }));
  }

  async getTip(): Promise<TipInfo> {
    const block = await this.fetchJson<{ height: number; slot: number; time?: number }>(`${this.baseUrl}/blocks/latest`);
    await this.sleep(this.delayMs);
    return { height: block.height, slot: block.slot, ...(typeof block.time === 'number' ? { time: block.time } : {}) };
  }

  getPageSize(): number {
    return this.config.pageSize;
  }

  /** The network magic of the chain this API serves (genesis), to tell a base URL on another network. */
  async getNetworkMagic(): Promise<number | undefined> {
    const genesis = await this.fetchJson<{ network_magic?: number }>(`${this.baseUrl}/genesis`);
    await this.sleep(this.delayMs);
    return typeof genesis?.network_magic === 'number' ? genesis.network_magic : undefined;
  }

  async fetchNativeScript(policyId: string): Promise<unknown | null> {
    const url = `${this.baseUrl}/scripts/${policyId}/json`;
    try {
      // Blockfrost-shaped APIs answer {json: <cardano-cli script>} here (Demeter checked live); Koios script_info returns the script itself.
      const data = await this.fetchJson<{ json?: unknown }>(url);
      await this.sleep(this.delayMs);
      return data?.json ?? null;
    } catch (err: any) {
      if (err?.status === 404) return null;
      throw err;
    }
  }
}
