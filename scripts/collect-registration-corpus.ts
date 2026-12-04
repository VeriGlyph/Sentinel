/**
 * Regenerates tests/fixtures/registrations/{network}.json and {network}.txcbor.json.
 *
 * Usage:
 *   npx ts-node scripts/collect-registration-corpus.ts <mainnet|preprod> [--repin]
 *   npx ts-node scripts/collect-registration-corpus.ts --repin-offline <mainnet|preprod>
 *
 * --repin-offline recomputes pinned_status, pinned_errors and the divergence list from the committed
 * fixture with the same harness the test uses. It needs no network or database access and leaves every
 * other fixture field and the transaction CBOR file untouched.
 *
 * Environment:
 *   PGHOST, PGPORT, PGDATABASE, PGUSER (password via ~/.pgpass): a cardano-db-sync database for the network.
 *   KOIOS_URL        Koios base URL (default https://api.koios.rest/api/v1, or https://preprod.koios.rest/api/v1).
 *   SENTINEL_URL     Sentinel API used for live statuses, mainnet only (default https://sentinel.veriglyph.io).
 *   DBSYNC_VERSION   Free-text db-sync version recorded in the fixture sources.
 *
 * The database is queried only by tx.hash, script.hash and tx_id, never by metadata key alone.
 * Existing pinned_status values and divergence reasons are kept unless --repin is given; new
 * transactions get the status the current code produces. With --repin a divergence reason is kept only
 * while the transaction's pinned status is unchanged and it still diverges.
 *
 * Nothing is written when a transaction on the Koios list is missing from db-sync, when a transaction
 * has no db-sync json (the Blockfrost provider skips such items, so the test cannot represent them), or
 * when a transaction pinned in the existing fixture is absent from the new collection.
 */
import fs from 'fs';
import path from 'path';
// pg ships no types and @types/pg is not a dependency.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Client } = require('pg');
import { CorpusFile, CorpusTx, runPipeline } from '../tests/helpers/registration-corpus';

const args = process.argv.slice(2);
const offline = args.includes('--repin-offline');
const repin = args.includes('--repin') || offline;
const network = args.find((a) => !a.startsWith('--')) as 'mainnet' | 'preprod';
if (network !== 'mainnet' && network !== 'preprod') {
  console.error('usage: collect-registration-corpus.ts <mainnet|preprod> [--repin]');
  console.error('       collect-registration-corpus.ts --repin-offline <mainnet|preprod>');
  process.exit(2);
}
const fail = (msg: string): never => {
  console.error(`refusing to write: ${msg}`);
  return process.exit(1);
};

const dir = path.join(__dirname, '..', 'tests', 'fixtures', 'registrations');
const koios =
  process.env.KOIOS_URL ??
  (network === 'mainnet' ? 'https://api.koios.rest/api/v1' : 'https://preprod.koios.rest/api/v1');
const sentinel = process.env.SENTINEL_URL ?? 'https://sentinel.veriglyph.io';

async function getJson(url: string, init?: RequestInit): Promise<any> {
  // Plain fetch with no identifying headers.
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return res.json();
}

const pinDivergences = (txs: CorpusTx[], prev: CorpusFile | null, repin: boolean): CorpusFile['divergences'] => {
  if (network !== 'mainnet') return [];
  const prevDiv = new Map((prev?.divergences ?? []).map((d) => [d.tx, d]));
  return txs
    .filter((t) => t.pinned_status !== t.live_status)
    .map((t) => {
      const old = prevDiv.get(t.hash);
      const keep = old && (!repin || old.pinned === t.pinned_status);
      return { tx: t.hash, live: t.live_status, pinned: t.pinned_status, reason: keep ? old.reason : '' };
    });
};

const chunks = <T>(xs: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

const policyOf = (json: any): string | null => {
  const scope = json?.['1']?.['1'];
  if (!Array.isArray(scope) || scope[0] !== 0) return null;
  const v = scope[1];
  const s = Array.isArray(v) ? v.join('') : v;
  return typeof s === 'string' ? s.replace(/^0x/i, '').toLowerCase() : null;
};

async function repinOffline() {
  const file = path.join(dir, `${network}.json`);
  const prev: CorpusFile = JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = await runPipeline(prev);
  for (const t of prev.txs) {
    const r = result.get(t.hash);
    if (!r) return fail(`${t.hash} produced no pipeline result (no db-sync json)`);
    t.pinned_status = r.status;
    t.pinned_errors = r.errors;
  }
  prev.divergences = pinDivergences(prev.txs, prev, true);
  fs.writeFileSync(file, JSON.stringify(prev, null, 1) + '\n');
  const counts = prev.txs.reduce<Record<string, number>>((a, t) => ((a[t.pinned_status] = (a[t.pinned_status] ?? 0) + 1), a), {});
  console.log('pinned', counts, 'divergences', prev.divergences.length);
  const blank = prev.divergences.filter((d) => !d.reason.trim()).length;
  if (blank) console.log(`${blank} divergence(s) need a reason written in the fixture`);
}

async function main() {
  if (offline) return repinOffline();
  // 1. Transaction list from Koios.
  const list: { tx_hash: string; block_height: number }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await getJson(
      `${koios}/tx_by_metalabel?_label=867&offset=${offset}&limit=1000&order=block_height.asc,tx_hash.asc`
    );
    list.push(...page);
    if (page.length < 1000) break;
  }
  const hashes = [...new Set(list.map((r) => r.tx_hash))];
  const cutoff = Math.max(...list.map((r) => r.block_height));
  console.log(`${network}: ${hashes.length} txs, cutoff ${cutoff}`);

  // 2. Live statuses (mainnet only).
  const live = new Map<string, any>();
  if (network === 'mainnet') {
    for (const status of ['valid', 'invalid', 'unparsed']) {
      const rows = await getJson(`${sentinel}/certificates?status=${status}&limit=1000`);
      const arr = Array.isArray(rows) ? rows : rows.data ?? rows.items ?? [];
      if (arr.length >= 1000) throw new Error(`status ${status} hit the 1000 row cap`);
      arr.forEach((r: any) => live.set(r.txHash, r));
    }
  }

  // 3. db-sync: metadatum, block position, scripts, and (preprod) tx CBOR.
  const db = new Client();
  await db.connect();
  await db.query("SET statement_timeout = '60s'");
  const txs: CorpusTx[] = [];
  const scripts: Record<string, unknown> = {};
  const txCbor: Record<string, string> = {};
  const ids = new Map<string, number>();
  const noJson: string[] = [];
  for (const batch of chunks(hashes, 40)) {
    const { rows: txRows } = await db.query(
      `SELECT encode(t.hash,'hex') AS hash, t.id AS tx_id, b.block_no, b.slot_no, t.block_index
         FROM tx t JOIN block b ON b.id = t.block_id
        WHERE t.hash = ANY($1::bytea[])`,
      [batch.map((h) => Buffer.from(h, 'hex'))]
    );
    // tx_metadata is looked up by tx_id (indexed); key has no index of its own.
    const { rows: mdRows } = await db.query(
      `SELECT tx_id, encode(bytes,'hex') AS bytes, json FROM tx_metadata
        WHERE tx_id = ANY($1::bigint[]) AND key = 867`,
      [txRows.map((r: any) => r.tx_id)]
    );
    const md = new Map<number, any>(mdRows.map((r: any) => [Number(r.tx_id), r]));
    for (const r of txRows) {
      const m = md.get(Number(r.tx_id));
      if (!m) continue;
      if (!m.json) noJson.push(r.hash);
      ids.set(r.hash, Number(r.tx_id));
      txs.push({
        hash: r.hash,
        block_height: Number(r.block_no),
        slot: Number(r.slot_no),
        block_index: Number(r.block_index),
        metadatum_cbor_hex: m.bytes,
        metadatum_json: m.json,
        bytes_in_tx_cbor: null,
        value_in_tx_cbor: null,
        live_status: null,
        live_errors: null,
        pinned_status: 'unparsed',
        pinned_errors: null,
      });
    }
  }
  const missing = hashes.filter((h) => !ids.has(h));
  if (missing.length) fail(`in the Koios list but not in db-sync with a label 867 row: ${missing.join(' ')}`);
  if (noJson.length) fail(`null db-sync json, which the Blockfrost provider would skip: ${noJson.join(' ')}`);

  const policies = [...new Set(txs.map((t) => policyOf(t.metadatum_json)).filter((p): p is string => !!p))];
  for (const batch of chunks(policies, 40)) {
    const { rows } = await db.query(
      `SELECT encode(hash,'hex') AS hash, json FROM script
        WHERE hash = ANY($1::bytea[]) AND type = 'timelock'`,
      [batch.map((h) => Buffer.from(h, 'hex'))]
    );
    for (const r of rows) scripts[r.hash] = r.json;
  }

  if (network === 'preprod') {
    for (const batch of chunks([...ids.entries()], 40)) {
      const { rows } = await db.query(
        `SELECT tx_id, encode(bytes,'hex') AS cbor FROM tx_cbor WHERE tx_id = ANY($1::bigint[])`,
        [batch.map(([, id]) => id)]
      );
      const byId = new Map<number, string>(rows.map((r: any): [number, string] => [Number(r.tx_id), r.cbor]));
      for (const [h, id] of batch) if (byId.has(id)) txCbor[h] = byId.get(id)!;
    }
  }
  await db.end();

  if (network === 'mainnet') {
    for (const batch of chunks(hashes, 20)) {
      const rows = await getJson(`${koios}/tx_cbor`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ _tx_hashes: batch }),
      });
      for (const r of rows) txCbor[r.tx_hash] = r.cbor;
    }
  }

  // db-sync's bytes are a one-entry map {867: value} (header a1190363) rebuilt around the value, so the
  // whole string can miss when the transaction carries other labels. The value alone is checked too.
  const occurs = (raw: string, needle: string) => {
    for (let i = raw.indexOf(needle); i >= 0; i = raw.indexOf(needle, i + 1)) if (i % 2 === 0) return true;
    return false;
  };
  for (const t of txs) {
    const raw = txCbor[t.hash];
    if (raw) {
      t.bytes_in_tx_cbor = occurs(raw, t.metadatum_cbor_hex);
      t.value_in_tx_cbor = occurs(raw, t.metadatum_cbor_hex.slice(8));
    }
    const l = live.get(t.hash);
    t.live_status = l ? l.status : null;
    t.live_errors = l?.validationErrors ?? null;
  }
  txs.sort((a, b) => a.block_height - b.block_height || a.block_index - b.block_index);

  // 4. Pin what the current code produces; keep earlier pins and reasons unless --repin.
  const file = path.join(dir, `${network}.json`);
  const prev: CorpusFile | null = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const prevTx = new Map((prev?.txs ?? []).map((t) => [t.hash, t]));
  const lost = (prev?.txs ?? []).filter((t) => !txs.some((n) => n.hash === t.hash)).map((t) => t.hash);
  if (lost.length) fail(`pinned in the existing fixture but absent from this collection: ${lost.join(' ')}`);
  const result = await runPipeline({ network, txs, scripts });
  for (const t of txs) {
    const old = prevTx.get(t.hash);
    if (old && !repin) {
      t.pinned_status = old.pinned_status;
      t.pinned_errors = old.pinned_errors;
    } else {
      const r = result.get(t.hash)!;
      t.pinned_status = r.status;
      t.pinned_errors = r.errors;
    }
  }
  const divergences = pinDivergences(txs, prev, repin);

  const out: CorpusFile = {
    network,
    cutoff_block_height: cutoff,
    collected_on: new Date().toISOString().slice(0, 10),
    sources: {
      tx_list: 'Koios tx_by_metalabel, label 867',
      metadata_and_scripts: `cardano-db-sync ${process.env.DBSYNC_VERSION ?? ''}`.trim(),
      tx_cbor: network === 'mainnet' ? 'Koios tx_cbor' : 'cardano-db-sync tx_cbor table',
      live_status: network === 'mainnet' ? 'Sentinel public API /certificates' : 'none',
    },
    divergences,
    scripts,
    txs,
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
  fs.writeFileSync(path.join(dir, `${network}.txcbor.json`), JSON.stringify(txCbor, null, 1) + '\n');
  const count = (k: 'live_status' | 'pinned_status') =>
    txs.reduce<Record<string, number>>((a, t) => ((a[String(t[k])] = (a[String(t[k])] ?? 0) + 1), a), {});
  console.log('live', count('live_status'), 'pinned', count('pinned_status'));
  console.log('policies', policies.length, 'with script', Object.keys(scripts).length);
  console.log('divergences', divergences.length);
  const known = txs.filter((t) => t.bytes_in_tx_cbor !== null);
  console.log(
    'bytes in tx cbor: matches',
    known.filter((t) => t.bytes_in_tx_cbor).length,
    'misses',
    known.filter((t) => !t.bytes_in_tx_cbor).map((t) => t.hash.slice(0, 8)).join(' '),
    '| value only: matches',
    known.filter((t) => t.value_in_tx_cbor).length,
    'misses',
    known.filter((t) => !t.value_in_tx_cbor).map((t) => t.hash.slice(0, 8)).join(' ')
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
