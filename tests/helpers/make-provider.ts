import { BlockfrostProvider } from '../../src/providers/blockfrost';
import { KoiosProvider } from '../../src/providers/koios';

/** The provider a deployment with only `PROVIDER=<name>` builds. */
export function makeProvider(name: 'blockfrost' | 'koios', opts: { pageSize?: number }) {
  if (name === 'koios') return new KoiosProvider({ network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, pageSize: opts.pageSize });
  return new BlockfrostProvider({ projectId: 'preprodkey', network: 'preprod', metadataKey: 867, rateLimitPerSecond: 1000, pageSize: opts.pageSize });
}
