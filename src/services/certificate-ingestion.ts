import cbor from 'cbor';
import { validateCip88, verifyCip88Signatures, getHash, isSignedByPoolColdKey } from '../lib/cip88';
import { CertificateRecord, CertificateStatus, SerialisedRecord } from '../models/certificate';
import { ProviderEvent } from '../providers/provider';
import { InMemoryCertificateStore } from './certificate-service';
import { PgCertificateStore } from './db';
import { isHex, normalizeHex } from '../lib/hex';

export interface IngestionResult {
  record: CertificateRecord;
  ok: boolean;
}

export interface NativeScriptResolver {
  fetchNativeScript(policyId: string): Promise<unknown | null>;
}

function determineCertificateType(version: number, scopeType: string): string {
  if (version === 2 && scopeType === 'stake_pool') return 'cip-151';
  return 'cip-88';
}

const normalizePolicyId = (policyId?: string) => (policyId ? normalizeHex(policyId) : undefined);

const tryDecodeCbor = (hex: string): unknown => {
  try {
    return cbor.decode(Buffer.from(normalizeHex(hex), 'hex'));
  } catch {
    return hex;
  }
};

const extractKeyHashes = (script: unknown): string[] => {
  const hashes: string[] = [];
  const visit = (node: unknown) => {
    if (!node && node !== 0) return;
    if (Buffer.isBuffer(node)) {
      hashes.push(node.toString('hex'));
      return;
    }
    if (typeof node === 'string') {
      const norm = normalizeHex(node);
      hashes.push(norm);
      if (isHex(norm)) {
        const decoded = tryDecodeCbor(norm);
        if (decoded !== norm) visit(decoded);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if (obj.keyHash && typeof obj.keyHash === 'string') hashes.push(normalizeHex(obj.keyHash));
      // `scripts` is among the values, so it is visited here once; visiting it separately doubled the work at every level.
      Object.values(obj).forEach(visit);
    }
  };
  visit(script);
  return hashes;
};

const containsAnyKeyHash = (scripts: unknown[], targetHashes: string[]): boolean => {
  const targets = targetHashes.map(normalizeHex);
  for (const script of scripts) {
    const hashes = extractKeyHashes(script);
    if (hashes.some((h) => targets.includes(normalizeHex(h)))) {
      return true;
    }
  }
  return false;
};

type Guarded<T> = { ok: true; value: T } | { ok: false; message: string };

// Runs pure validation code so that an input that makes it throw becomes a verdict for that one event.
// Store and provider calls are never run through this, so their failures still propagate.
function guarded<T>(fn: () => T): Guarded<T> {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/** The validation error of a native script registration whose script could not be fetched. */
export const SCRIPT_UNAVAILABLE = 'native script body unavailable for policy verification';

export const NO_JSON_RENDERING = 'metadata has no JSON rendering (the provider returned null)';

export const UNSERIALISABLE_PAYLOAD = { unserialisable: true };

/** Payloads nested deeper than this are not stored: no real registration nests deeper than a handful of levels, and the cap bounds what Sentinel stores and serves. */
export const MAX_PAYLOAD_DEPTH = 1000;

/** The nonce column is a signed 64-bit integer; this is a limit of Sentinel's storage, not a rule of the standard. */
const NONCE_LIMIT = 2 ** 63;

const failureMessage = (message: string) => `verification failed: ${message}`;

/** Marks a store or provider call, so that its failure leaves per-event isolation and propagates. */
class ExternalFailure extends Error {
  constructor(public readonly cause: unknown) {
    super('external failure');
  }
}

async function external<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new ExternalFailure(err);
  }
}

function normalizeMetadata(event: ProviderEvent): unknown {
  if (event.metadataKey === 867) {
    // Some providers may hand us only the registration object; wrap it under 867 if needed
    if (event.payload && typeof event.payload === 'object' && !(event.payload as Record<string, unknown>)[867]) {
      return { 867: event.payload };
    }
  }
  return event.payload;
}

/** Nesting depth of a JSON-like value, measured without recursion; stops counting past the limit. */
function nestingDepth(value: unknown, limit: number): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (node === null || typeof node !== 'object') continue;
    deepest = Math.max(deepest, depth);
    if (deepest > limit) return deepest;
    for (const child of Array.isArray(node) ? node : Object.values(node)) stack.push([child, depth + 1]);
  }
  return deepest;
}

// PostgreSQL refuses \u0000 in jsonb and text, though JSON.stringify writes it.
const NUL_ESCAPE = /(^|[^\\])(\\\\)*\\u0000/;
const sanitiseText = (text: string) => text.replace(/\u0000/g, '\\u0000');

function serialise(record: CertificateRecord): SerialisedRecord {
  const depth = nestingDepth([record.rawPayload, record.parsedPayload], MAX_PAYLOAD_DEPTH + 1);
  if (depth > MAX_PAYLOAD_DEPTH + 1) throw new Error(`payload is nested deeper than ${MAX_PAYLOAD_DEPTH} levels`);
  const text = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
  const out: SerialisedRecord = {
    rawPayload: JSON.stringify(record.rawPayload ?? null),
    parsedPayload: text(record.parsedPayload),
    validationErrors: text(record.validationErrors),
    signatureVerifiedBy: text((record.parsedPayload as any)?.signatureVerifiedBy),
  };
  if (NUL_ESCAPE.test(out.rawPayload) || (out.parsedPayload && NUL_ESCAPE.test(out.parsedPayload))) {
    throw new Error('payload contains a NUL character, which the database cannot store');
  }
  return out;
}

/** Makes a record storable when its payloads are not: markers in place of the payloads, a null nonce, invalid. */
function asUnstorable(
  record: CertificateRecord,
  reason: string,
  prefix = 'payload could not be stored'
): { record: CertificateRecord; serialised: SerialisedRecord } {
  const fallback: CertificateRecord = {
    ...record,
    rawPayload: UNSERIALISABLE_PAYLOAD,
    parsedPayload: undefined,
    nonce: undefined,
    status: 'invalid',
    validationErrors: [...(record.validationErrors ?? []), sanitiseText(`${prefix}: ${reason}`)],
  };
  return { record: fallback, serialised: serialise(fallback) };
}

const isDataException = (err: unknown) =>
  (err instanceof RangeError && /Maximum call stack size exceeded/.test(err.message)) ||
  (typeof (err as any)?.code === 'string' && /^22/.test((err as any).code));

/** What the database or driver said, without the SQL statement knex puts in front of it. */
function storageReason(err: unknown): string {
  const code = typeof (err as any)?.code === 'string' ? `SQLSTATE ${(err as any).code}: ` : '';
  const message = err instanceof Error ? err.message : String(err);
  const at = message.indexOf(' - ');
  return `${code}${(at >= 0 ? message.slice(at + 3) : message).slice(0, 200)}`;
}

interface Evaluation {
  record: CertificateRecord;
  scopeId?: string;
}

/** Everything that depends on the input. Store and provider calls go through `external`, nothing else may escape. */
async function evaluate(
  event: ProviderEvent,
  store: InMemoryCertificateStore | PgCertificateStore,
  options?: { nativeScriptResolver?: NativeScriptResolver }
): Promise<Evaluation> {
  const metadata = normalizeMetadata(event);
  const validated: Guarded<ReturnType<typeof validateCip88>> = event.metadataUnavailable
    ? { ok: true, value: { ok: false, errors: [NO_JSON_RENDERING] } }
    : guarded(() => validateCip88(metadata));
  const validation: ReturnType<typeof validateCip88> = validated.ok
    ? validated.value
    : { ok: false, errors: [failureMessage(validated.message)] };

  let status: CertificateStatus = validation.ok
    ? 'valid'
    : event.metadataUnavailable
    ? 'unparsed'
    : validation.errors.some((e) => String(e).toLowerCase().includes('unsupported scope'))
    ? 'unparsed'
    : 'invalid';

  let signatureValid = false;
  let signatureErrors: string[] | undefined;
  let signatureVerifiedBy: string[] | undefined;
  const ingestionErrors: string[] = validation.ok ? [] : validation.errors.map(String);
  let nonce = validation.data?.nonce;

  if (validation.ok && validation.data && validation.registrationRaw) {
    const data = validation.data;
    const registrationRaw = validation.registrationRaw;
    const scopeIdHex = data.scope.policyId ?? data.scope.poolId;
    const scopeId = scopeIdHex ? normalizeHex(scopeIdHex) : undefined;

    // Nonce replay protection
    const incomingNonce = data.nonce;
    if (scopeId && incomingNonce !== undefined) {
      const maxNonce =
        'getMaxNonce' in store && typeof store.getMaxNonce === 'function'
          ? await external<number | undefined>(() => (store as any).getMaxNonce(scopeId))
          : undefined;
      if (maxNonce !== undefined && incomingNonce <= maxNonce) {
        status = 'invalid';
        ingestionErrors.push(`nonce ${incomingNonce} not greater than existing max ${maxNonce}`);
      }
    }
    if (incomingNonce !== undefined && (!Number.isInteger(incomingNonce) || incomingNonce >= NONCE_LIMIT)) {
      status = 'invalid';
      nonce = undefined;
      ingestionErrors.push(
        'nonce exceeds what Sentinel can store (its database column is a signed 64-bit integer); this is a storage limit, not a rule of the standard'
      );
    }

    const signed = guarded(() => verifyCip88Signatures(registrationRaw, data));
    if (!signed.ok) {
      status = 'invalid';
      ingestionErrors.push(failureMessage(signed.message));
    } else {
      const sigResult = signed.value;
      signatureValid = sigResult.status === 'valid';
      signatureErrors = sigResult.errors.length ? sigResult.errors : undefined;
      signatureVerifiedBy = sigResult.verifiedBy;

      if (sigResult.status === 'invalid') {
        status = 'invalid';
        ingestionErrors.push(...(sigResult.errors || []));
      } else if (sigResult.status === 'unsupported' && status === 'valid') {
        status = 'unparsed';
      }
    }

    if (status === 'valid' && data.scope.scopeType === 'stake_pool') {
      const poolId = data.scope.poolId;
      const verifiedBy = signatureVerifiedBy ?? [];
      const poolCheck = guarded(() => !!poolId && isSignedByPoolColdKey(poolId, verifiedBy));
      if (!poolCheck.ok) {
        status = 'invalid';
        ingestionErrors.push(failureMessage(poolCheck.message));
      } else if (!poolCheck.value) {
        status = 'invalid';
        ingestionErrors.push('no witness signed by the pool cold key');
      }
    }

    if (status === 'valid' && data.scope.scopeType === 'native_script' && signatureVerifiedBy?.length) {
      const verifiedBy = signatureVerifiedBy;
      const prepared = guarded(() => ({
        witnessKeyHashes: verifiedBy.map((pk) => getHash(normalizeHex(pk), 28)),
        policyId: normalizePolicyId(data.scope.policyId),
        policyScripts: (data.scope.policyScripts ?? []) as unknown[],
      }));
      if (!prepared.ok) {
        status = 'invalid';
        ingestionErrors.push(failureMessage(prepared.message));
      } else {
        const { witnessKeyHashes, policyId } = prepared.value;
        let policyScripts = prepared.value.policyScripts;

        if (!policyScripts.length && policyId && options?.nativeScriptResolver) {
          const resolver = options.nativeScriptResolver;
          const fetched = await external(() => resolver.fetchNativeScript(policyId));
          if (fetched) policyScripts = [fetched];
        }

        if (!policyScripts.length) {
          status = 'unparsed';
          ingestionErrors.push(SCRIPT_UNAVAILABLE);
        } else {
          const found = guarded(() => containsAnyKeyHash(policyScripts, witnessKeyHashes));
          if (!found.ok) {
            status = 'invalid';
            ingestionErrors.push(failureMessage(found.message));
          } else if (!found.value) {
            status = 'invalid';
            ingestionErrors.push('signing key not found in native script policy');
          }
        }
      }
    }
  }

  const scopeType = validation.data?.scope.scopeType === 'stake_pool' ? 'pool' : 'policy';
  const scopeIdHex = validation.data?.scope.policyId ?? validation.data?.scope.poolId;
  const scopeId = scopeIdHex ? normalizeHex(scopeIdHex) : undefined;
  const certificateType = validation.data
    ? determineCertificateType(validation.data.version, validation.data.scope.scopeType)
    : 'unknown';

  const record: CertificateRecord = {
    id: `${event.txHash}-${event.metadataKey ?? 'unknown'}`,
    txHash: event.txHash,
    blockHeight: event.blockHeight,
    slot: event.slot,
    blockIndex: event.blockIndex,
    provider: event.provider,
    metadataKey: event.metadataKey,
    rawPayload: event.payload,
    parsedPayload: validation.data
      ? {
          ...validation.data,
          signatureValid,
          signatureErrors,
          signatureVerifiedBy,
        }
      : undefined,
    certificateType,
    status,
    validationErrors: ingestionErrors.length ? ingestionErrors.map(sanitiseText) : undefined,
    observedAt: event.observedAt,
    validatedAt: new Date().toISOString(),
    scopeType,
    scopeId,
    nonce,
  };
  return { record, scopeId };
}

/** The scope (policy or pool id, lower case hex) an event registers for, or undefined when its payload does not parse to one. */
export function scopeIdOfEvent(event: ProviderEvent): string | undefined {
  const validated = guarded(() => validateCip88(normalizeMetadata(event)));
  if (!validated.ok || !validated.value.ok || !validated.value.data) return undefined;
  const id = validated.value.data.scope.policyId ?? validated.value.data.scope.poolId;
  return id ? normalizeHex(id) : undefined;
}

export async function ingestProviderEvents(
  events: ProviderEvent[],
  store: InMemoryCertificateStore | PgCertificateStore,
  options?: { nativeScriptResolver?: NativeScriptResolver }
): Promise<IngestionResult[]> {
  const results: IngestionResult[] = [];

  for (const event of events) {
    let evaluation: Evaluation;
    try {
      evaluation = await evaluate(event, store, options);
    } catch (err) {
      if (err instanceof ExternalFailure) throw err.cause;
      // Anything the guards inside evaluate missed is still a property of this one input.
      const message = err instanceof Error ? err.message : String(err);
      evaluation = {
        record: {
          id: `${event.txHash}-${event.metadataKey ?? 'unknown'}`,
          txHash: event.txHash,
          blockHeight: event.blockHeight,
          slot: event.slot,
          blockIndex: event.blockIndex,
          provider: event.provider,
          metadataKey: event.metadataKey,
          rawPayload: event.payload,
          certificateType: 'unknown',
          status: 'invalid',
          validationErrors: [sanitiseText(failureMessage(message))],
          observedAt: event.observedAt,
          validatedAt: new Date().toISOString(),
          scopeType: 'policy',
        },
      };
    }
    const { scopeId } = evaluation;
    let record = evaluation.record;

    // If we've already ingested this tx and scope, skip re-processing to avoid nonce/self-conflicts.
    if (scopeId) {
      // A rolled back row is out of service: the transaction is back on chain and is judged again.
      const existing = (await store.getCertificates({ txHash: event.txHash, scopeId })).filter((r) => r.status !== 'rolled_back');
      if (existing.length) {
        results.push({ record: existing[0], ok: existing[0].status === 'valid' });
        continue;
      }
    }

    // The store writes JSON text produced here, once. A payload that cannot be turned into text the database
    // accepts is a property of the registration, not a store failure, so it is recorded as invalid with a
    // marker in place of the payloads instead of failing the write on every retry.
    let serialised: SerialisedRecord;
    const text = guarded(() => serialise(record));
    if (text.ok) {
      serialised = text.value;
    } else {
      ({ record, serialised } = asUnstorable(record, text.message));
    }

    try {
      await store.upsertCertificate(record, serialised);
    } catch (err) {
      // A data exception (SQLSTATE class 22) or a stack overflow is the input's doing, not the database being down.
      if (!isDataException(err)) throw err;
      ({ record, serialised } = asUnstorable(record, storageReason(err), 'storage rejected'));
      await store.upsertCertificate(record, serialised);
    }
    results.push({ record, ok: record.status === 'valid' });
  }

  return results;
}
