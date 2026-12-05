import cors from 'cors';
import express from 'express';
import pino from 'pino';
import { loadConfig, parseConfirmMs, parseCount } from './config';
import { buildProvider, ChainProvider, DEMETER_DEFAULT_RATE_LIMIT } from './providers/build';
import { ProviderCheckpoint } from './providers/provider';
import { certificatesRouter } from './routes/certificates';
import { InMemoryCertificateStore } from './services/certificate-service';
import { PgCertificateStore } from './services/db';
import { Follower } from './services/follower';
import { RULES_VERSION, rejudgeIfRulesChanged } from './services/rejudge';

const logger = pino({
  transport: {
    target: 'pino-pretty',
    options: { translateTime: 'SYS:standard' },
  },
});

async function main() {
  const app = express();
  const useDb = process.env.DATABASE_URL || process.env.DB_HOST;
  const store = useDb ? new PgCertificateStore() : new InMemoryCertificateStore();
  const config = loadConfig();

  let provider: ChainProvider | undefined;
  let startHeight: number | undefined;
  let checkpointKey = '';
  let checkpoint: ProviderCheckpoint = { cursor: 1 };

  const built = buildProvider(config, (message, info) => logger.warn(info ?? {}, message), (message, info) => logger.error(info ?? {}, message));
  if (built) {
    provider = built.provider;
    startHeight = built.startHeight;
    checkpointKey = built.checkpointKey;
    if (config.providers && built.members.length > 1) {
      logger.info({ members: built.members, startHeight, ...config.failover }, 'provider failover configured');
    } else if (built.members[0] === 'koios') {
      logger.info({ provider: provider.name, startHeight, rateLimit: config.koios?.rateLimitPerSecond, keyed: !!config.koios?.apiKey }, 'koios provider configured');
    } else if (built.members[0] === 'demeter') {
      logger.info({ provider: provider.name, startHeight, rateLimit: config.demeter?.rateLimitPerSecond ?? DEMETER_DEFAULT_RATE_LIMIT }, 'demeter provider configured');
    } else {
      logger.info({ provider: provider.name, startHeight, rateLimit: config.blockfrost?.rateLimitPerSecond }, 'blockfrost provider configured');
    }
  } else if (config.provider === 'koios') {
    logger.warn('Koios provider not configured; set KOIOS_NETWORK (or BLOCKFROST_NETWORK) to enable');
  } else {
    logger.warn('Blockfrost provider not configured; set BLOCKFROST_PROJECT_ID and BLOCKFROST_NETWORK to enable');
  }

  app.use(cors());
  app.use(express.json());
  app.use('/certificates', certificatesRouter(store));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  const port = config.port;
  app.listen(port, () => logger.info(`API listening on :${port}`));

  const basePollIntervalMs = process.env.POLL_INTERVAL_MS ? Number(process.env.POLL_INTERVAL_MS) : 5000;
  const tipPollIntervalMs = process.env.TIP_POLL_INTERVAL_MS ? Number(process.env.TIP_POLL_INTERVAL_MS) : 60000;
  const reconcileEnv = Number(process.env.RECONCILE_INTERVAL_MS);
  const reconcileIntervalMs = process.env.RECONCILE_INTERVAL_MS && Number.isFinite(reconcileEnv) && reconcileEnv >= 0 ? reconcileEnv : 3_600_000;
  let nextPollInterval = basePollIntervalMs;

  const loadCheckpoint = async () => {
    if (useDb && provider) {
      const dbCheckpoint = await (store as PgCertificateStore).getCheckpoint(checkpointKey);
      if (dbCheckpoint) {
        checkpoint = { cursor: dbCheckpoint.cursor, lastTxHash: dbCheckpoint.lastTxHash };
      }
    }
  };

  await loadCheckpoint();

  // Verdicts stored under older validation rules are judged again from the stored payloads before the first poll.
  // A scope with registrations in one block whose order is not stored needs the provider; where that cannot be had the
  // scope is left as it was and the whole is tried again on the rollback check's schedule.
  const rejudgeOptions = {
    log: { info: (msg: string, info?: Record<string, unknown>) => logger.info(info, msg), warn: (msg: string, info?: Record<string, unknown>) => logger.warn(info, msg) },
    lookup: provider ? (txHash: string) => provider!.fetchTx(txHash) : undefined,
  };
  let rejudgeDone = false;
  try {
    rejudgeDone = (await rejudgeIfRulesChanged(store, rejudgeOptions)).recordedVersion >= RULES_VERSION;
  } catch (err) {
    logger.error({ err }, 'could not judge stored verdicts again; they are tried again at the next rollback check and at the next start');
  }

  const follower = provider
    ? new Follower(
        provider,
        store,
        {
          startHeight,
          reconcileIntervalMs,
          retryRejudge: rejudgeDone ? undefined : async () => (await rejudgeIfRulesChanged(store, rejudgeOptions)).recordedVersion >= RULES_VERSION,
          rollbackCheckIntervalMs: parseCount('ROLLBACK_CHECK_INTERVAL_MS', process.env.ROLLBACK_CHECK_INTERVAL_MS, 3_600_000, (m) => logger.warn(m)),
          rollbackConfirmMs: parseConfirmMs(process.env.ROLLBACK_CONFIRM_MS, (m) => logger.warn(m)),
          rollbackWindowBlocks: parseCount('ROLLBACK_WINDOW_BLOCKS', process.env.ROLLBACK_WINDOW_BLOCKS, 2160, (m) => logger.warn(m)),
          maxPositionLookups: parseCount('ROLLBACK_MAX_LOOKUPS', process.env.ROLLBACK_MAX_LOOKUPS, 200, (m) => logger.warn(m)),
          maxRollbackCandidates: parseCount('ROLLBACK_MAX_CANDIDATES', process.env.ROLLBACK_MAX_CANDIDATES, 10, (m) => logger.warn(m)),
          saveCheckpoint: async (cp) => {
            if (useDb) await (store as PgCertificateStore).setCheckpoint(checkpointKey, cp.cursor!, cp.lastTxHash);
          },
          log: (msg, info) => logger.info(info, msg),
          warn: (msg, info) => logger.warn(info, msg),
        },
        checkpoint
      )
    : undefined;

  const poll = async () => {
    if (!follower) return;
    try {
      const result = await follower.step();
      nextPollInterval = result.atTip ? tipPollIntervalMs : basePollIntervalMs;
    } catch (err) {
      logger.error({ err }, 'provider poll failed');
      if ((err as any)?.status === 404) {
        nextPollInterval = tipPollIntervalMs;
      }
    } finally {
      setTimeout(poll, nextPollInterval);
    }
  };

  poll();
}

main().catch((err) => {
  logger.error(err, 'server failed');
  process.exit(1);
});
