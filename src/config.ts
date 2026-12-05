import dotenv from 'dotenv';

dotenv.config();

export type ProviderName = 'blockfrost' | 'koios';
/** Members of a PROVIDERS list. */
export type MemberName = 'koios' | 'blockfrost' | 'demeter';
type Network = 'mainnet' | 'preprod' | 'preview';

export interface FailoverSettings {
  /** A member whose tip block is older than this many seconds is stale. */
  maxLagSeconds: number;
  /** A member's tip is checked at most this often. */
  healthIntervalMs: number;
  /** A failed member is not tried first again for this long. */
  cooldownMs: number;
}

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
  /** Set when PROVIDERS is: the members in order of preference. Each member's settings are in koios, blockfrost and demeter. */
  providers?: MemberName[];
  demeter?: {
    apiKey: string;
    network: Network;
    /** DEMETER_BASE_URL, or the per-network default. */
    baseUrl: string;
    startHeight?: number;
    rateLimitPerSecond?: number;
    pageSize?: number;
  };
  failover?: FailoverSettings;
  /** With PROVIDERS: the follower's start height, from the first listed member that sets one. */
  startHeight?: number;
}

/** Demeter's Blockfrost-compatible API for a network. */
export function demeterBaseUrl(network: Network): string {
  return `https://cardano-${network}.blockfrost-m1.dmtr.host/api/v0`;
}

const MEMBER_NAMES: readonly MemberName[] = ['koios', 'blockfrost', 'demeter'];

/** An ordered, comma separated list of members; unknown or repeated names stop startup. Unset or empty gives undefined. */
export function parseProviders(raw: string | undefined): MemberName[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const names = raw.split(',').map((n) => n.trim().toLowerCase());
  const seen = new Set<string>();
  for (const n of names) {
    if (!(MEMBER_NAMES as readonly string[]).includes(n)) throw new Error(`PROVIDERS=${JSON.stringify(raw)} names ${JSON.stringify(n)}, which is not one of ${MEMBER_NAMES.join(', ')}`);
    if (seen.has(n)) throw new Error(`PROVIDERS=${JSON.stringify(raw)} names ${n} more than once`);
    seen.add(n);
  }
  return names as MemberName[];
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
  if ((env.PROVIDERS ?? '').trim() !== '') {
    if ((env.PROVIDER ?? '').trim() !== '') throw new Error('PROVIDER and PROVIDERS are both set; use PROVIDER for one provider or PROVIDERS for an ordered list');
    return loadGroupConfig(env, parseProviders(env.PROVIDERS)!);
  }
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

/** The configuration of a PROVIDERS list: every listed member needs its own settings, and all must be on one network. */
function loadGroupConfig(env: NodeJS.ProcessEnv, providers: MemberName[]): AppConfig {
  const port = env.PORT ? Number(env.PORT) : 3000;
  const config: AppConfig = { port, provider: providers[0] === 'koios' ? 'koios' : 'blockfrost', providers };
  const networks: { setting: string; network: Network }[] = [];
  const startHeights: (number | undefined)[] = [];
  const start = (...raw: (string | undefined)[]) => {
    const v = raw.find((r) => r);
    return v ? Number(v) : undefined;
  };
  for (const name of providers) {
    if (name === 'koios') {
      const network = env.KOIOS_NETWORK
        ? parseNetwork(env.KOIOS_NETWORK, 'KOIOS_NETWORK')
        : parseNetwork(env.BLOCKFROST_NETWORK, 'KOIOS_NETWORK (or BLOCKFROST_NETWORK)');
      networks.push({ setting: env.KOIOS_NETWORK ? 'KOIOS_NETWORK' : 'BLOCKFROST_NETWORK', network });
      const startHeight = start(env.KOIOS_START_HEIGHT, env.BLOCKFROST_START_HEIGHT);
      startHeights.push(startHeight);
      config.koios = {
        network,
        apiKey: env.KOIOS_API_KEY || undefined,
        baseUrl: env.KOIOS_BASE_URL || undefined,
        startHeight,
        rateLimitPerSecond: parseRateLimit(env.KOIOS_RATE_LIMIT, 'KOIOS_RATE_LIMIT'),
        pageSize: parsePageSize(env.KOIOS_PAGE_SIZE, console.warn, 'KOIOS_PAGE_SIZE'),
      };
    } else if (name === 'blockfrost') {
      if (!env.BLOCKFROST_PROJECT_ID) throw new Error('PROVIDERS lists blockfrost, which needs BLOCKFROST_PROJECT_ID');
      const network = parseNetwork(env.BLOCKFROST_NETWORK, 'BLOCKFROST_NETWORK');
      networks.push({ setting: 'BLOCKFROST_NETWORK', network });
      const startHeight = start(env.BLOCKFROST_START_HEIGHT);
      startHeights.push(startHeight);
      config.blockfrost = {
        projectId: env.BLOCKFROST_PROJECT_ID,
        network,
        baseUrl: env.BLOCKFROST_BASE_URL || undefined,
        startHeight,
        rateLimitPerSecond: parseRateLimit(env.BLOCKFROST_RATE_LIMIT, 'BLOCKFROST_RATE_LIMIT'),
        pageSize: parsePageSize(env.BLOCKFROST_PAGE_SIZE),
      };
    } else {
      if (!env.DEMETER_API_KEY) throw new Error('PROVIDERS lists demeter, which needs DEMETER_API_KEY');
      const network = parseNetwork(env.DEMETER_NETWORK, 'DEMETER_NETWORK');
      networks.push({ setting: 'DEMETER_NETWORK', network });
      const startHeight = start(env.DEMETER_START_HEIGHT, env.BLOCKFROST_START_HEIGHT);
      startHeights.push(startHeight);
      config.demeter = {
        apiKey: env.DEMETER_API_KEY,
        network,
        baseUrl: env.DEMETER_BASE_URL || demeterBaseUrl(network),
        startHeight,
        rateLimitPerSecond: parseRateLimit(env.DEMETER_RATE_LIMIT, 'DEMETER_RATE_LIMIT'),
        pageSize: parsePageSize(env.DEMETER_PAGE_SIZE, console.warn, 'DEMETER_PAGE_SIZE'),
      };
    }
  }
  const odd = networks.find((n) => n.network !== networks[0].network);
  if (odd) {
    throw new Error(`PROVIDERS members are on different networks: ${networks.map((n) => `${n.setting}=${n.network}`).join(', ')}`);
  }
  const maxLagSeconds = parseCount('PROVIDER_MAX_LAG_SECONDS', env.PROVIDER_MAX_LAG_SECONDS, 600);
  // Koios and Blockfrost tips trail the clock by up to a minute in normal operation, so a smaller bound would condemn healthy members.
  if (maxLagSeconds < 60) throw new Error(`PROVIDER_MAX_LAG_SECONDS=${maxLagSeconds} is below the minimum of 60`);
  config.failover = {
    maxLagSeconds,
    healthIntervalMs: parseCount('PROVIDER_HEALTH_INTERVAL_MS', env.PROVIDER_HEALTH_INTERVAL_MS, 300_000),
    cooldownMs: parseCount('PROVIDER_COOLDOWN_MS', env.PROVIDER_COOLDOWN_MS, 300_000),
  };
  // The follower has one start height; the first listed member that sets one decides it.
  config.startHeight = startHeights.find((s) => s !== undefined);
  return config;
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
