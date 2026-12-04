import { LabelItem, ProviderClient, TxPosition } from './provider';

type SupportedNetwork = 'mainnet' | 'preprod' | 'preview';

/** Largest `count` Blockfrost accepts on a listing. */
export const MAX_PAGE_SIZE = 100;

export interface BlockfrostConfig {
  /** Receives the warning when the configured page size is clamped. Defaults to console.warn. */
  warn?: (message: string) => void;
  projectId: string;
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
}

const NETWORK_BASE: Record<SupportedNetwork, string> = {
  mainnet: 'https://cardano-mainnet.blockfrost.io/api/v0',
  preprod: 'https://cardano-preprod.blockfrost.io/api/v0',
  preview: 'https://cardano-preview.blockfrost.io/api/v0',
};

export class BlockfrostProvider implements ProviderClient {
  public readonly name = 'blockfrost';
  private readonly config: Required<Omit<BlockfrostConfig, 'warn'>>;
  private readonly delayMs: number;
  private readonly baseUrl: string;

  constructor(config: BlockfrostConfig) {
    if (!config.projectId) {
      throw new Error('Blockfrost projectId required');
    }
    if (config.pageSize !== undefined && config.pageSize > MAX_PAGE_SIZE) {
      (config.warn ?? console.warn)(`Blockfrost page size ${config.pageSize} exceeds the maximum of ${MAX_PAGE_SIZE}; using ${MAX_PAGE_SIZE}`);
    }
    this.config = {
      metadataKey: config.metadataKey,
      network: config.network,
      projectId: config.projectId,
      pageSize: Math.min(config.pageSize ?? 50, MAX_PAGE_SIZE),
      rateLimitPerSecond: config.rateLimitPerSecond ?? 10,
    };
    this.baseUrl = NETWORK_BASE[config.network];
    this.delayMs = Math.ceil(1000 / this.config.rateLimitPerSecond);
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const res = await fetch(url, {
      headers: { project_id: this.config.projectId },
    });
    if (!res.ok) {
      const body = await res.text();
      const err: any = new Error(`Blockfrost error ${res.status}: ${body}`);
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as T;
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async fetchTx(txHash: string): Promise<TxPosition> {
    const url = `${this.baseUrl}/txs/${txHash}`;
    const tx = await this.fetchJson<BlockfrostTx>(url);
    await this.sleep(this.delayMs);
    return { txHash: tx.hash, blockHeight: tx.block_height, slot: tx.slot };
  }

  async listPage(page: number, order: 'asc' | 'desc', count: number): Promise<LabelItem[]> {
    const url = `${this.baseUrl}/metadata/txs/labels/${this.config.metadataKey}?order=${order}&page=${page}&count=${count}`;
    const items = await this.fetchJson<BlockfrostMetadataItem[]>(url);
    await this.sleep(this.delayMs);
    return items.map((item) => ({
      txHash: item.tx_hash,
      metadataKey: Number(item.label ?? this.config.metadataKey) || this.config.metadataKey,
      payload: item.json_metadata ?? null,
    }));
  }

  getPageSize(): number {
    return this.config.pageSize;
  }

  async fetchNativeScript(policyId: string): Promise<unknown | null> {
    const url = `${this.baseUrl}/scripts/${policyId}/json`;
    try {
      const data = await this.fetchJson<{ script: unknown }>(url);
      await this.sleep(this.delayMs);
      return data?.script ?? null;
    } catch (err: any) {
      if (err?.status === 404) return null;
      throw err;
    }
  }
}
