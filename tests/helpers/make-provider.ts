import { loadConfig } from '../../src/config';
import { buildProvider } from '../../src/providers/build';

/** The provider a deployment with only `PROVIDER=<name>` (or `PROVIDERS=<name>`) builds, through the same code as startup. */
export function makeProvider(name: 'blockfrost' | 'koios', opts: { pageSize?: number }, via: 'PROVIDER' | 'PROVIDERS' = 'PROVIDER') {
  const env: NodeJS.ProcessEnv = {
    [via]: name,
    BLOCKFROST_PROJECT_ID: 'preprodkey',
    BLOCKFROST_NETWORK: 'preprod',
    BLOCKFROST_RATE_LIMIT: '1000',
    KOIOS_RATE_LIMIT: '1000',
    ...(opts.pageSize ? { BLOCKFROST_PAGE_SIZE: String(opts.pageSize), KOIOS_PAGE_SIZE: String(opts.pageSize) } : {}),
  };
  return buildProvider(loadConfig(env))!.provider;
}
