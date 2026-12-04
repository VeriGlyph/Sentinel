import dotenv from 'dotenv';

dotenv.config();

export type ProviderName = 'blockfrost' | 'koios';

export interface AppConfig {
  port: number;
  /** Which chain provider feeds the follower; defaults to blockfrost. */
  provider: ProviderName;
  koios?: {
    network: 'mainnet' | 'preprod' | 'preview';
    apiKey?: string;
    baseUrl?: string;
    startHeight?: number;
    rateLimitPerSecond?: number;
    pageSize?: number;
  };
  blockfrost?: {
    projectId: string;
    network: 'mainnet' | 'preprod' | 'preview';
    baseUrl?: string;
    startHeight?: number;
    rateLimitPerSecond?: number;
    pageSize?: number;
  };
}

/** A page size must be a positive integer; anything else falls back to the provider's default, with a warning. */
export function parsePageSize(
  raw: string | undefined,
  warn: (message: string) => void = console.warn,
  name = 'BLOCKFROST_PAGE_SIZE'
): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    warn(`${name}=${JSON.stringify(raw)} is not a positive integer; using the default`);
    return undefined;
  }
  return value;
}

/** A rate limit must be a positive number; an unusable value stops startup, because it would divide by zero or stall every request. */
export function parseRateLimit(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name}=${JSON.stringify(raw)} must be a positive number`);
  return value;
}

/** Unset or empty selects blockfrost; anything but blockfrost or koios stops startup. */
export function parseProvider(raw: string | undefined): ProviderName {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'blockfrost') return 'blockfrost';
  if (value === 'koios') return 'koios';
  throw new Error(`PROVIDER=${JSON.stringify(raw)} is not blockfrost or koios`);
}

const NETWORKS = ['mainnet', 'preprod', 'preview'] as const;

function parseNetwork(raw: string | undefined, name: string): 'mainnet' | 'preprod' | 'preview' {
  if (!raw) throw new Error(`${name} is required (one of ${NETWORKS.join(', ')})`);
  if (!(NETWORKS as readonly string[]).includes(raw)) throw new Error(`${name}=${JSON.stringify(raw)} is not one of ${NETWORKS.join(', ')}`);
  return raw as 'mainnet' | 'preprod' | 'preview';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = env.PORT ? Number(env.PORT) : 3000;
  const provider = parseProvider(env.PROVIDER);
  const projectId = env.BLOCKFROST_PROJECT_ID;
  const network = env.BLOCKFROST_NETWORK as 'mainnet' | 'preprod' | 'preview' | undefined;
  const blockfrostRate = parseRateLimit(env.BLOCKFROST_RATE_LIMIT, 'BLOCKFROST_RATE_LIMIT');

  const blockfrost =
    projectId && network
      ? {
          projectId,
          network,
          baseUrl: env.BLOCKFROST_BASE_URL || undefined,
          startHeight: env.BLOCKFROST_START_HEIGHT ? Number(env.BLOCKFROST_START_HEIGHT) : undefined,
          rateLimitPerSecond: blockfrostRate,
          pageSize: parsePageSize(env.BLOCKFROST_PAGE_SIZE),
        }
      : undefined;

  const startHeight = env.KOIOS_START_HEIGHT || env.BLOCKFROST_START_HEIGHT;
  const koios =
    provider === 'koios'
      ? {
          network: env.KOIOS_NETWORK
            ? parseNetwork(env.KOIOS_NETWORK, 'KOIOS_NETWORK')
            : parseNetwork(env.BLOCKFROST_NETWORK, 'KOIOS_NETWORK (or BLOCKFROST_NETWORK)'),
          apiKey: env.KOIOS_API_KEY || undefined,
          baseUrl: env.KOIOS_BASE_URL || undefined,
          startHeight: startHeight ? Number(startHeight) : undefined,
          rateLimitPerSecond: parseRateLimit(env.KOIOS_RATE_LIMIT, 'KOIOS_RATE_LIMIT'),
          pageSize: parsePageSize(env.KOIOS_PAGE_SIZE, console.warn, 'KOIOS_PAGE_SIZE'),
        }
      : undefined;

  return { port, provider, blockfrost, koios };
}

/** A count setting: a non-negative integer, or the default with a warning. */
export function parseCount(name: string, raw: string | undefined, fallback: number, warn: (message: string) => void = console.warn): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    warn(`${name}=${JSON.stringify(raw)} is not a non-negative integer; using ${fallback}`);
    return fallback;
  }
  return value;
}

/**
 * The delay between the two checks that must both miss a registration before it is retired: decimal digits only,
 * from a minute to six hours (a longer delay can outlast the rollback window, so no candidate would be confirmed).
 */
export function parseConfirmMs(raw: string | undefined, warn: (message: string) => void = console.warn): number {
  const fallback = 900_000;
  if (raw === undefined || raw === '') return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < 60_000 || value > 21_600_000) {
    warn(`ROLLBACK_CONFIRM_MS=${JSON.stringify(raw)} is not a whole number of milliseconds from 60000 to 21600000; using ${fallback}`);
    return fallback;
  }
  return value;
}
