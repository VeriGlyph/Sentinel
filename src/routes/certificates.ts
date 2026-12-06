import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { z } from 'zod';
import { InMemoryCertificateStore } from '../services/certificate-service';
import { PgCertificateStore } from '../services/db';
import { TTLCache } from '../services/cache';
import { calidusStateOf, latestValid } from '../services/calidus-status';

/** Express 4 does not catch a rejected promise from a handler, and Node ends the process on one; a failure becomes a 500. */
function guard(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((err) => {
      console.error('certificates request failed', err instanceof Error ? err.message : String(err));
      if (res.headersSent) return next(err);
      res.status(500).json({ error: 'internal error' });
    });
  };
}

export function certificatesRouter(store: InMemoryCertificateStore | PgCertificateStore): Router {
  const router = Router();
  const querySchema = z.object({
    status: z.enum(['valid', 'invalid', 'unparsed', 'rolled_back']).optional(),
    type: z.string().optional(),
    tx: z.string().optional(),
    provider: z.string().optional(),
    scopeId: z.string().optional(),
    scopeType: z.enum(['policy', 'pool']).optional(),
  });

  router.get('/', guard(async (req, res) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const records = await store.getCertificates({
      status: parsed.data.status as any,
      type: parsed.data.type,
      txHash: parsed.data.tx,
      provider: parsed.data.provider,
      scopeId: parsed.data.scopeId,
      scopeType: parsed.data.scopeType,
    });
    return res.json({ data: records });
  }));

  // `scope` is required: a request without it, or with any other value, is answered 400.
  const latestSchema = z.object({
    scope: z.enum(['policy', 'pool']),
    // A policy or pool id: 28 bytes of hex, with or without 0x, in either case.
    id: z.string().regex(/^(0x)?[0-9a-f]{56}$/i),
    slot: z.string().regex(/^\d{1,15}$/).optional(),
  });
  // Entries expire after 60 seconds and also as soon as the store has been written to, so a registration taken
  // out of service (or a new one) is served on the next request.
  const cache = new TTLCache<{ revision: number; body: Record<string, unknown> }>(60000);
  const revisionOf = () => (store as { revision?: number }).revision ?? 0;

  router.get('/latest', guard(async (req, res) => {
    const parsed = latestSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const scopeType = parsed.data.scope;
    const scopeId = parsed.data.id.replace(/^0x/i, '').toLowerCase();
    const slot = parsed.data.slot !== undefined ? Number(parsed.data.slot) : undefined;
    const cacheKey = `${scopeType}:${scopeId}:${slot ?? 'latest'}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.revision === revisionOf()) return res.json({ ...cached.body, cached: true });

    // One read answers both `data` and `calidus`, so they cannot disagree and no write can fall between them.
    const revision = revisionOf();
    const rows = (await store.getScopeCertificates(scopeId)).filter((r) => r.scopeType === scopeType);
    const record = latestValid(rows, slot);
    if (!record) return res.status(404).json({ error: 'not found' });
    const body: Record<string, unknown> = { data: record };
    if (scopeType === 'pool') body.calidus = calidusStateOf(rows, slot);
    cache.set(cacheKey, { revision, body });
    return res.json(body);
  }));

  return router;
}
