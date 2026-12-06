import { CertificateRecord, CertificateStatus, ScopeType, ROLLED_BACK_MESSAGE, SerialisedRecord } from '../models/certificate';

export interface CertificateFilters {
  status?: CertificateStatus;
  type?: string;
  txHash?: string;
  provider?: string;
  scopeId?: string;
  scopeType?: ScopeType;
}

export class InMemoryCertificateStore {
  private store: Map<string, CertificateRecord> = new Map();
  private writes = 0;
  private rulesVersion = 0;

  /** Counts writes, so a reader that caches results can tell they have gone stale. */
  get revision(): number {
    return this.writes;
  }

  async upsertCertificate(record: CertificateRecord, _serialised?: SerialisedRecord): Promise<void> {
    this.writes++;
    this.store.set(record.id, record);
  }

  async getCertificates(filters: CertificateFilters = {}): Promise<CertificateRecord[]> {
    return [...this.store.values()].filter((record) => {
      if (filters.status && record.status !== filters.status) return false;
      if (filters.type && record.certificateType !== filters.type) return false;
      if (filters.txHash && record.txHash !== filters.txHash) return false;
      if (filters.provider && record.provider !== filters.provider) return false;
      if (filters.scopeId && record.scopeId !== filters.scopeId) return false;
      if (filters.scopeType && record.scopeType !== filters.scopeType) return false;
      return true;
    });
  }

  /** Hashes of stored transactions that are still in service; a rolled back one is not stored as far as the follower is concerned. */
  async getStoredTxHashes(txHashes: string[]): Promise<Set<string>> {
    const wanted = new Set(txHashes);
    return new Set(
      [...this.store.values()].filter((r) => r.status !== 'rolled_back' && wanted.has(r.txHash)).map((r) => r.txHash)
    );
  }

  async getRolledBackTxHashes(txHashes: string[]): Promise<Set<string>> {
    const wanted = new Set(txHashes);
    return new Set([...this.store.values()].filter((r) => r.status === 'rolled_back' && wanted.has(r.txHash)).map((r) => r.txHash));
  }

  /** In-service rows at or above `minHeight`. */
  async getCertificatesFromHeight(minHeight: number): Promise<CertificateRecord[]> {
    return [...this.store.values()].filter((r) => r.status !== 'rolled_back' && r.blockHeight >= minHeight);
  }

  /** In-service rows for the given transaction hashes. */
  async getCertificatesByTxHashes(txHashes: string[]): Promise<CertificateRecord[]> {
    const wanted = new Set(txHashes);
    return [...this.store.values()].filter((r) => r.status !== 'rolled_back' && wanted.has(r.txHash));
  }

  /** How many rows are in service, whatever their age. */
  async countInService(): Promise<number> {
    return [...this.store.values()].filter((r) => r.status !== 'rolled_back').length;
  }

  /** In-service rows that have no block index yet, oldest first. */
  async getRowsMissingBlockIndex(limit: number): Promise<CertificateRecord[]> {
    return [...this.store.values()]
      .filter((r) => r.status !== 'rolled_back' && r.blockIndex === undefined)
      .sort((a, b) => a.blockHeight - b.blockHeight)
      .slice(0, limit);
  }

  async setBlockIndex(id: string, blockIndex: number): Promise<void> {
    const row = this.store.get(id);
    if (!row) return;
    this.writes++;
    this.store.set(id, { ...row, blockIndex });
  }

  /** Every row of a scope, in no particular order. */
  async getScopeCertificates(scopeId: string): Promise<CertificateRecord[]> {
    return [...this.store.values()].filter((r) => r.scopeId === scopeId);
  }

  async markRolledBack(ids: string[]): Promise<void> {
    for (const id of ids) {
      const row = this.store.get(id);
      if (!row) continue;
      this.writes++;
      this.store.set(id, { ...row, status: 'rolled_back', validationErrors: [...(row.validationErrors ?? []), ROLLED_BACK_MESSAGE] });
    }
  }

  async updatePosition(id: string, blockHeight: number, slot: number, blockIndex?: number): Promise<void> {
    const row = this.store.get(id);
    if (!row) return;
    this.writes++;
    this.store.set(id, { ...row, blockHeight, slot, blockIndex });
  }

  async deleteCertificates(ids: string[]): Promise<void> {
    for (const id of ids) {
      this.writes++;
      this.store.delete(id);
    }
  }

  /** Runs `fn` and undoes every write it made if it throws. */
  async withTransaction<T>(fn: (store: InMemoryCertificateStore) => Promise<T>): Promise<T> {
    const snapshot = new Map(this.store);
    try {
      return await fn(this);
    } catch (err) {
      this.store = snapshot;
      this.writes++;
      throw err;
    }
  }

  /** Distinct scope ids of the rows in service. */
  async getScopeIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const r of this.store.values()) if (r.status !== 'rolled_back' && r.scopeId) ids.add(r.scopeId);
    return [...ids].sort();
  }

  /** In-service rows that carry no scope, oldest first. */
  async getScopelessCertificates(): Promise<CertificateRecord[]> {
    return [...this.store.values()]
      .filter((r) => r.status !== 'rolled_back' && !r.scopeId)
      .sort((a, b) => a.blockHeight - b.blockHeight || (a.id < b.id ? -1 : 1));
  }

  /** The version of the validation rules the stored verdicts were last judged under; 0 when none was recorded. */
  async getRulesVersion(): Promise<number> {
    return this.rulesVersion;
  }

  async setRulesVersion(version: number): Promise<void> {
    this.rulesVersion = version;
  }

  /** The highest valid nonce of a scope; a scope is its type ('policy' or 'pool') and id together (STA-001), and the type is required so that no caller counts another type's rows. */
  async getMaxNonce(scopeId: string, scopeType: ScopeType): Promise<number | undefined> {
    const matching = [...this.store.values()].filter(
      (r) => r.scopeId === scopeId && r.status === 'valid' && r.scopeType === scopeType
    );
    if (!matching.length) return undefined;
    return Math.max(...matching.map((r) => r.nonce ?? 0));
  }

  /** The valid registration with the highest nonce for the scope; `scopeType` ('policy' or 'pool') keeps a policy id and a pool id apart, and is required. */
  async getLatestCertificate(scopeId: string, slot: number | undefined, scopeType: ScopeType): Promise<CertificateRecord | undefined> {
    const matching = [...this.store.values()].filter(
      (r) => r.scopeId === scopeId && r.status === 'valid' && r.scopeType === scopeType
    );
    const filtered = slot !== undefined ? matching.filter((r) => r.slot <= slot) : matching;
    return filtered.sort((a, b) => (b.nonce ?? 0) - (a.nonce ?? 0) || b.slot - a.slot)[0];
  }
}
