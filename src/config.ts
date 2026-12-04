import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  port: number;
  blockfrost?: {
    projectId: string;
    network: 'mainnet' | 'preprod' | 'preview';
    startHeight?: number;
    rateLimitPerSecond?: number;
    pageSize?: number;
  };
}

/** A page size must be a positive integer; anything else falls back to the provider's default, with a warning. */
export function parsePageSize(raw: string | undefined, warn: (message: string) => void = console.warn): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    warn(`BLOCKFROST_PAGE_SIZE=${JSON.stringify(raw)} is not a positive integer; using the default`);
    return undefined;
  }
  return value;
}

export function loadConfig(): AppConfig {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const projectId = process.env.BLOCKFROST_PROJECT_ID;
  const network = process.env.BLOCKFROST_NETWORK as 'mainnet' | 'preprod' | 'preview' | undefined;

  const blockfrost =
    projectId && network
      ? {
          projectId,
          network,
          startHeight: process.env.BLOCKFROST_START_HEIGHT
            ? Number(process.env.BLOCKFROST_START_HEIGHT)
            : undefined,
          rateLimitPerSecond: process.env.BLOCKFROST_RATE_LIMIT
            ? Number(process.env.BLOCKFROST_RATE_LIMIT)
            : undefined,
          pageSize: parsePageSize(process.env.BLOCKFROST_PAGE_SIZE),
        }
      : undefined;

  return { port, blockfrost };
}
