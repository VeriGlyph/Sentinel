import { readFileSync } from 'fs';
import path from 'path';
import { blake2bHex } from 'blakejs';
import { CorpusFile } from './helpers/registration-corpus';
import { txBodyAndLabelValue } from './helpers/cbor-spans';

/**
 * Checks the fixtures against themselves: the stored transaction CBOR must hash to the transaction id, and
 * the label 867 value inside its auxiliary data must equal the fixture's db-sync metadatum bytes without
 * the map header.
 */
const dir = path.join(__dirname, 'fixtures', 'registrations');
const read = <T>(name: string): T => JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
const HEADER = 'a1190363'; // one-entry map {867: ...} that db-sync puts in front of the value

describe.each(['mainnet', 'preprod'])('registration corpus integrity: %s', (network) => {
  const corpus = read<CorpusFile>(`${network}.json`);
  const txCbor = read<Record<string, string>>(`${network}.txcbor.json`);

  it('has transaction CBOR for every transaction', () => {
    expect(corpus.txs.filter((t) => !txCbor[t.hash]).map((t) => t.hash)).toEqual([]);
  });

  it('hashes every transaction body to its transaction id', () => {
    const bad = corpus.txs.filter((t) => {
      const raw = Buffer.from(txCbor[t.hash], 'hex');
      const { body } = txBodyAndLabelValue(raw, 867);
      return blake2bHex(raw.subarray(body[0], body[1]), undefined, 32) !== t.hash;
    });
    expect(bad.map((t) => t.hash)).toEqual([]);
  });

  it('carries the stored label 867 value in the auxiliary data', () => {
    const bad = corpus.txs.filter((t) => {
      const raw = Buffer.from(txCbor[t.hash], 'hex');
      const { labelValue } = txBodyAndLabelValue(raw, 867);
      expect(t.metadatum_cbor_hex.startsWith(HEADER)).toBe(true);
      return !labelValue || raw.subarray(labelValue[0], labelValue[1]).toString('hex') !== t.metadatum_cbor_hex.slice(HEADER.length);
    });
    expect(bad.map((t) => t.hash)).toEqual([]);
  });
});
