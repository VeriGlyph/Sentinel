import { AppConfig, MemberName } from '../config';
import { BlockfrostProvider } from './blockfrost';
import { FallbackMember, FallbackProvider } from './fallback';
import { KoiosProvider } from './koios';
import { ProviderClient } from './provider';

export type ChainProvider = ProviderClient & { fetchNativeScript(policyId: string): Promise<unknown | null> };

export interface BuiltProvider {
  provider: ChainProvider;
  startHeight?: number;
  /** Key of the saved cursor: the provider's name, or the group's stable key. */
  checkpointKey: string;
  /** Members in order of preference, for the startup log. */
  members: string[];
}

/** Demeter's Blockfrost-compatible API accepts its key in the `project_id` header, as Blockfrost does. */
export const DEMETER_DEFAULT_RATE_LIMIT = 0.7;

/** Network magics of the chains Sentinel can follow, from their genesis files. */
const NETWORK_MAGIC = { mainnet: 764824073, preprod: 1, preview: 2 } as const;

function buildMember(name: MemberName, config: AppConfig, warn: (message: string) => void): { member: ChainProvider; startHeight?: number } {
  if (name === 'koios') {
    const k = config.koios!;
    return {
      member: new KoiosProvider({
        network: k.network,
        metadataKey: 867,
        apiKey: k.apiKey,
        baseUrl: k.baseUrl,
        rateLimitPerSecond: k.rateLimitPerSecond,
        pageSize: k.pageSize,
        warn,
      }),
      startHeight: k.startHeight,
    };
  }
  if (name === 'demeter') {
    const d = config.demeter!;
    return {
      member: new BlockfrostProvider({
        name: 'demeter',
        projectId: d.apiKey,
        network: d.network,
        baseUrl: d.baseUrl,
        metadataKey: 867,
        rateLimitPerSecond: d.rateLimitPerSecond ?? DEMETER_DEFAULT_RATE_LIMIT,
        pageSize: d.pageSize,
        warn,
      }),
      startHeight: d.startHeight,
    };
  }
  const b = config.blockfrost!;
  return {
    member: new BlockfrostProvider({
      projectId: b.projectId,
      network: b.network,
      baseUrl: b.baseUrl,
      metadataKey: 867,
      rateLimitPerSecond: b.rateLimitPerSecond,
      pageSize: b.pageSize,
      warn,
    }),
    startHeight: b.startHeight,
  };
}

/**
 * The provider the configuration selects, or undefined when the one chosen has no settings. With PROVIDER (or
 * nothing) it is exactly one provider; with PROVIDERS naming several, a fallback over them in the given order.
 */
export function buildProvider(
  config: AppConfig,
  warn: (message: string, info?: Record<string, unknown>) => void = console.warn,
  error: (message: string, info?: Record<string, unknown>) => void = console.error
): BuiltProvider | undefined {
  const warnText = (message: string) => warn(message);
  if (!config.providers) {
    const only = config.provider === 'koios' ? (config.koios ? 'koios' : undefined) : config.blockfrost ? 'blockfrost' : undefined;
    if (!only) return undefined;
    const { member, startHeight } = buildMember(only, config, warnText);
    return { provider: member, startHeight, checkpointKey: member.name, members: [member.name] };
  }
  const built = config.providers.map((n) => buildMember(n, config, warnText));
  if (built.length === 1) {
    const { member, startHeight } = built[0];
    return { provider: member, startHeight, checkpointKey: member.name, members: [member.name] };
  }
  const members = built.map((b) => b.member as FallbackMember);
  const f = config.failover!;
  const network = (config.koios ?? config.blockfrost ?? config.demeter)!.network;
  const fallback = new FallbackProvider(members, { ...f, warn, error, networkMagic: NETWORK_MAGIC[network] });
  return {
    provider: fallback,
    startHeight: config.startHeight,
    checkpointKey: fallback.checkpointKey,
    members: members.map((m) => m.name),
  };
}
