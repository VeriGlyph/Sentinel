import knexFactory, { Knex } from 'knex';
import { CertificateRecord, CertificateStatus, ScopeType, ROLLED_BACK_MESSAGE, SerialisedRecord } from '../models/certificate';

type CertificateRow = {
  id: string;
  tx_hash: string;
  block_height: number;
  slot: number;
  block_index?: number | null;
  provider: string;
  metadata_key: number;
  raw_payload: unknown;
  parsed_payload?: unknown;
  certificate_type?: string;
  status: CertificateStatus;
  validation_errors?: string[];
  observed_at: string | Date;
  validated_at?: string | Date;
  scope_type?: string;
  scope_id?: string;
  nonce?: number | string | null;
};

export interface CertificateFilters {
  status?: CertificateStatus;
  type?: string;
  txHash?: string;
  provider?: string;
  scopeId?: string;
  scopeType?: ScopeType;
}

/** The driver returns timestamps as Date objects; records carry ISO strings. */
const iso = (value: string | Date | undefined): string | undefined => (value instanceof Date ? value.toISOString() : value);

const toRecord = (row: CertificateRow): CertificateRecord => ({
  id: row.id,
  txHash: row.tx_hash,
  blockHeight: row.block_height,
  slot: row.slot,
  blockIndex: row.block_index ?? undefined,
  provider: row.provider,
  metadataKey: row.metadata_key,
  rawPayload: row.raw_payload,
  parsedPayload: row.parsed_payload,
  certificateType: row.certificate_type,
  status: row.status,
  validationErrors: row.validation_errors,
  observedAt: iso(row.observed_at) as string,
  validatedAt: iso(row.validated_at),
  scopeType: row.scope_type,
  scopeId: row.scope_id,
  nonce: row.nonce ? Number(row.nonce) : undefined,
});

export class PgCertificateStore {
  private knex: Knex | Knex.Transaction;
  private readonly inTransaction: boolean;
  /** Shared with the stores `withTransaction` hands out, so any write through any of them is counted. */
  private readonly writes: { n: number };

  constructor(knex?: Knex | Knex.Transaction, writes?: { n: number }) {
    this.inTransaction = !!knex;
    this.writes = writes ?? { n: 0 };
    this.knex =
      knex ??
      knexFactory({
        client: 'pg',
        connection: process.env.DATABASE_URL || {
          host: process.env.DB_HOST || '127.0.0.1',
          port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 5432,
          user: process.env.DB_USER || 'veriglyph',
          password: process.env.DB_PASSWORD || 'veriglyph',
          database: process.env.DB_NAME || 'veriglyph_indexer',
        },
        migrations: {
          directory: './migrations',
          extension: 'ts',
        },
      });
  }

  /** Counts writes, so a reader that caches results can tell they have gone stale. */
  get revision(): number {
    return this.writes.n;
  }

  /** Counts a write once it has committed; the stores a transaction hands out leave it to the one that opened it. */
  private bump(): void {
    if (!this.inTransaction) this.writes.n++;
  }

  async close(): Promise<void> {
    if (this.inTransaction) return;
    await (this.knex as Knex).destroy();
  }

  /** Runs `fn` against a store bound to one database transaction: it commits when `fn` returns and rolls back when it throws. */
  async withTransaction<T>(fn: (store: PgCertificateStore) => Promise<T>): Promise<T> {
    // Inside a transaction this opens a savepoint.
    try {
      return await (this.knex as Knex).transaction((trx) => fn(new PgCertificateStore(trx, this.writes)));
    } finally {
      this.bump();
    }
  }

  async upsertCertificate(record: CertificateRecord, serialised?: SerialisedRecord): Promise<void> {
    // Ingestion hands over the JSON text it already produced, so a payload is never stringified a second time
    // here, at a different stack depth. Callers that pass none get the text computed from the record.
    const text = serialised ?? {
      rawPayload: JSON.stringify(record.rawPayload ?? null),
      parsedPayload: record.parsedPayload === undefined ? null : JSON.stringify(record.parsedPayload),
      validationErrors: record.validationErrors === undefined ? null : JSON.stringify(record.validationErrors),
      signatureVerifiedBy:
        (record as any).parsedPayload?.signatureVerifiedBy === undefined
          ? null
          : JSON.stringify((record as any).parsedPayload.signatureVerifiedBy),
    };

    // Inside a transaction the write runs in a savepoint, so a data exception that the caller recovers from
    // does not leave the whole transaction aborted.
    const run = (db: Knex | Knex.Transaction) => this.insertRow(db, record, text);
    if (this.inTransaction) await (this.knex as Knex.Transaction).transaction((sp) => run(sp));
    else await run(this.knex);
    this.bump();
  }

  private async insertRow(knex: Knex | Knex.Transaction, record: CertificateRecord, text: SerialisedRecord): Promise<void> {
    await knex('certificates')
      .insert({
        id: record.id,
        tx_hash: record.txHash,
        block_height: record.blockHeight,
        slot: record.slot,
        block_index: record.blockIndex ?? null,
        provider: record.provider,
        metadata_key: record.metadataKey,
        raw_payload: knex.raw('?::jsonb', text.rawPayload),
        parsed_payload: record.parsedPayload ? knex.raw('?::jsonb', text.parsedPayload) : null,
        certificate_type: record.certificateType,
        status: record.status,
        validation_errors: record.validationErrors ? knex.raw('?::jsonb', text.validationErrors) : null,
        signature_valid: (record as any).parsedPayload?.signatureValid ?? null,
        signature_verified_by: (record as any).parsedPayload?.signatureVerifiedBy
          ? knex.raw('?::jsonb', text.signatureVerifiedBy)
          : null,
        observed_at: record.observedAt,
        validated_at: record.validatedAt,
        scope_type: record.scopeType ?? null,
        scope_id: record.scopeId ?? null,
        nonce: record.nonce ?? null,
      })
      .onConflict('id')
      .merge({
        block_height: record.blockHeight,
        slot: record.slot,
        block_index: record.blockIndex ?? null,
        provider: record.provider,
        metadata_key: record.metadataKey,
        raw_payload: knex.raw('?::jsonb', text.rawPayload),
        parsed_payload: record.parsedPayload ? knex.raw('?::jsonb', text.parsedPayload) : null,
        certificate_type: record.certificateType,
        status: record.status,
        validation_errors: record.validationErrors ? knex.raw('?::jsonb', text.validationErrors) : null,
        signature_valid: (record as any).parsedPayload?.signatureValid ?? null,
        signature_verified_by: (record as any).parsedPayload?.signatureVerifiedBy
          ? knex.raw('?::jsonb', text.signatureVerifiedBy)
          : null,
        observed_at: record.observedAt,
        validated_at: record.validatedAt,
        updated_at: knex.fn.now(),
        scope_type: record.scopeType ?? null,
        scope_id: record.scopeId ?? null,
        nonce: record.nonce ?? null,
      });
  }

  async getCertificates(filters: CertificateFilters = {}): Promise<CertificateRecord[]> {
    const rows = (await this.knex('certificates')
      .modify((qb) => {
        if (filters.status) qb.where('status', filters.status);
        if (filters.type) qb.where('certificate_type', filters.type);
        if (filters.txHash) qb.where('tx_hash', filters.txHash);
        if (filters.provider) qb.where('provider', filters.provider);
        if (filters.scopeId) qb.where('scope_id', filters.scopeId);
        if (filters.scopeType) qb.where('scope_type', filters.scopeType);
      })
      .orderBy('observed_at', 'desc')
      .limit(1000)) as CertificateRow[];

    return rows.map(toRecord);
  }

  async getStoredTxHashes(txHashes: string[]): Promise<Set<string>> {
    if (!txHashes.length) return new Set();
    const rows = (await this.knex('certificates')
      .whereIn('tx_hash', txHashes)
      .whereNot('status', 'rolled_back')
      .select('tx_hash')) as { tx_hash: string }[];
    return new Set(rows.map((r) => r.tx_hash));
  }

  async getRolledBackTxHashes(txHashes: string[]): Promise<Set<string>> {
    if (!txHashes.length) return new Set();
    const rows = (await this.knex('certificates')
      .whereIn('tx_hash', txHashes)
      .where('status', 'rolled_back')
      .select('tx_hash')) as { tx_hash: string }[];
    return new Set(rows.map((r) => r.tx_hash));
  }

  /** In-service rows at or above `minHeight`. */
  async getCertificatesFromHeight(minHeight: number): Promise<CertificateRecord[]> {
    const rows = (await this.knex('certificates')
      .whereNot('status', 'rolled_back')
      .where('block_height', '>=', minHeight)
      .orderBy('block_height', 'asc')) as CertificateRow[];
    return rows.map(toRecord);
  }

  /** In-service rows for the given transaction hashes. */
  async getCertificatesByTxHashes(txHashes: string[]): Promise<CertificateRecord[]> {
    if (!txHashes.length) return [];
    const rows = (await this.knex('certificates').whereIn('tx_hash', txHashes).whereNot('status', 'rolled_back')) as CertificateRow[];
    return rows.map(toRecord);
  }

  /** How many rows are in service, whatever their age. */
  async countInService(): Promise<number> {
    const row = (await this.knex('certificates').whereNot('status', 'rolled_back').count('* as n').first()) as { n: string | number };
    return Number(row.n);
  }

  /** Every row of a scope, in no particular order. */
  async getScopeCertificates(scopeId: string): Promise<CertificateRecord[]> {
    const rows = (await this.knex('certificates').where('scope_id', scopeId)) as CertificateRow[];
    return rows.map(toRecord);
  }

  async markRolledBack(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.knex('certificates')
      .whereIn('id', ids)
      .update({
        status: 'rolled_back',
        validation_errors: this.knex.raw("COALESCE(validation_errors, '[]'::jsonb) || ?::jsonb", JSON.stringify([ROLLED_BACK_MESSAGE])),
        updated_at: this.knex.fn.now(),
      });
    this.bump();
  }

  async updatePosition(id: string, blockHeight: number, slot: number, blockIndex?: number): Promise<void> {
    await this.knex('certificates')
      .where('id', id)
      .update({ block_height: blockHeight, slot, block_index: blockIndex ?? null, updated_at: this.knex.fn.now() });
    this.bump();
  }

  /** Records the position within the block of a row that was stored without one. */
  async setBlockIndex(id: string, blockIndex: number): Promise<void> {
    await this.knex('certificates').where('id', id).update({ block_index: blockIndex });
    this.bump();
  }

  /** In-service rows that have no block index yet, oldest first. */
  async getRowsMissingBlockIndex(limit: number): Promise<CertificateRecord[]> {
    const rows = (await this.knex('certificates')
      .whereNot('status', 'rolled_back')
      .whereNull('block_index')
      .orderBy('block_height', 'asc')
      .limit(limit)) as CertificateRow[];
    return rows.map(toRecord);
  }

  async deleteCertificates(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.knex('certificates').whereIn('id', ids).del();
    this.bump();
  }

  /** Distinct scope ids of the rows in service. */
  async getScopeIds(): Promise<string[]> {
    const rows = (await this.knex('certificates')
      .whereNot('status', 'rolled_back')
      .whereNotNull('scope_id')
      .distinct('scope_id')
      .orderBy('scope_id')) as { scope_id: string }[];
    return rows.map((r) => r.scope_id);
  }

  /** In-service rows that carry no scope, oldest first. */
  async getScopelessCertificates(): Promise<CertificateRecord[]> {
    const rows = (await this.knex('certificates')
      .whereNot('status', 'rolled_back')
      .whereNull('scope_id')
      .orderBy([{ column: 'block_height', order: 'asc' }, { column: 'id', order: 'asc' }])) as CertificateRow[];
    return rows.map(toRecord);
  }

  /** The version of the validation rules the stored verdicts were last judged under; 0 when none was recorded. */
  async getRulesVersion(): Promise<number> {
    const row = (await this.knex('sentinel_state').where('name', 'rules_version').first()) as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }

  async setRulesVersion(version: number): Promise<void> {
    await this.knex('sentinel_state')
      .insert({ name: 'rules_version', value: String(version) })
      .onConflict('name')
      .merge({ value: String(version), updated_at: this.knex.fn.now() });
  }

  /** The highest valid nonce of a scope; a scope is its type ('policy' or 'pool') and id together (STA-001), and the type is required so that no caller counts another type's rows. */
  async getMaxNonce(scopeId: string, scopeType: ScopeType): Promise<number | undefined> {
    const qb = this.knex('certificates').where({ scope_id: scopeId, scope_type: scopeType, status: 'valid' });
    const row = (await qb
      .max('nonce as max')
      .first()) as { max: number | string | null } | undefined;
    return row?.max !== null && row?.max !== undefined ? Number(row.max) : undefined;
  }

  /** The valid registration with the highest nonce for the scope; `scopeType` ('policy' or 'pool') keeps a policy id and a pool id apart, and is required. */
  async getLatestCertificate(scopeId: string, slot: number | undefined, scopeType: ScopeType): Promise<CertificateRecord | undefined> {
    const qb = this.knex('certificates')
      .where({ scope_id: scopeId, scope_type: scopeType, status: 'valid' })
      .orderBy([{ column: 'nonce', order: 'desc', nulls: 'last' }, { column: 'slot', order: 'desc' }]);
    if (slot !== undefined) {
      qb.andWhere('slot', '<=', slot);
    }
    const row = (await qb.first()) as CertificateRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  async getCheckpoint(provider: string): Promise<{ cursor: number; lastTxHash?: string } | undefined> {
    const row = await this.knex('provider_checkpoints').where('provider', provider).first();
    if (!row) return undefined;
    return { cursor: row.cursor, lastTxHash: row.last_tx_hash };
  }

  async setCheckpoint(provider: string, cursor: number, lastTxHash?: string): Promise<void> {
    await this.knex('provider_checkpoints')
      .insert({ provider, cursor, last_tx_hash: lastTxHash })
      .onConflict('provider')
      .merge({ cursor, last_tx_hash: lastTxHash, updated_at: this.knex.fn.now() });
  }
}
