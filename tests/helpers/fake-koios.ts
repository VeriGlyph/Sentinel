/** A stubbed Koios that serves the endpoints the provider uses, from an in-memory chain, and records every request. */
export interface FakeTx {
  hash: string;
  height: number;
  slot: number;
  /** Position in the block. */
  index: number;
  /** The label-867 JSON; null means db-sync holds NULL for it. */
  json: unknown | null;
}

export const BASE = 'https://preprod.koios.rest/api/v1';

export function fakeKoios(scripts: Record<string, unknown> = {}) {
  const chain: FakeTx[] = [];
  const requests: string[] = [];
  const headers: Headers[] = [];
  /** Statuses to answer with instead of serving, consumed one per request. */
  const failures: number[] = [];
  /** Hashes the POST endpoints answer without, as a lagging instance does (200 with no row). */
  const lagging = new Set<string>();
  const add = (tx: FakeTx) => chain.push(tx);
  const byChainOrder = () => [...chain].sort((a, b) => a.height - b.height || a.index - b.index);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  const stub = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const path = url.slice(BASE.length);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${path}`);
    headers.push(new Headers(init?.headers));
    const fail = failures.shift();
    if (fail) return new Response('{"message":"stubbed failure"}', { status: fail });
    // Public Koios rejects POST bodies over 5120 bytes.
    if (init?.body && String(init.body).length > 5120) return new Response('Payload too large', { status: 413 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const served = (hashes: string[]) => hashes.filter((h) => !lagging.has(h)).map((hash) => chain.find((c) => c.hash === hash)).filter((c): c is FakeTx => !!c);

    if (method === 'GET' && path.startsWith('/tx_by_metalabel?')) {
      const q = new URLSearchParams(path.split('?')[1]);
      if (q.get('_label') !== '867') return json([]);
      // PostgREST order=block_height.<dir>,tx_hash.<dir>
      const [h, t] = (q.get('order') ?? '').split(',');
      const sign = h?.endsWith('.desc') ? -1 : 1;
      const tsign = t?.endsWith('.desc') ? -1 : 1;
      const eq = q.get('block_height')?.match(/^eq\.(\d+)$/);
      const rows = chain
        .filter((c) => !eq || c.height === Number(eq[1]))
        .sort((a, b) => sign * (a.height - b.height) || tsign * (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
      const offset = Number(q.get('offset') ?? 0);
      const limit = Number(q.get('limit') ?? 1000);
      return json(
        rows.slice(offset, offset + limit).map((r) => ({ tx_hash: r.hash, block_hash: `block-${r.height}-${r.slot}`, block_height: r.height, epoch_no: 1, absolute_slot: r.slot, tx_timestamp: 0 }))
      );
    }
    if (method === 'POST' && path === '/tx_metadata') {
      return json(
        served(body._tx_hashes as string[]).map((c) => ({ tx_hash: c.hash, metadata: c.json === null ? null : { '867': c.json } }))
      );
    }
    if (method === 'POST' && path === '/tx_info') {
      return json(
        served(body._tx_hashes as string[]).map((c) => ({ tx_hash: c.hash, block_hash: 'b', block_height: c.height, absolute_slot: c.slot, tx_block_index: c.index }))
      );
    }
    if (method === 'GET' && path === '/tip') {
      const top = byChainOrder().pop();
      return json([{ hash: 'b', epoch_no: 1, abs_slot: top?.slot ?? 0, block_height: top?.height ?? 0, block_no: top?.height ?? 0 }]);
    }
    if (method === 'POST' && path === '/script_info') {
      return json(
        (body._script_hashes as string[])
          .filter((h) => scripts[h] !== undefined)
          .map((h) => ({ script_hash: h, creation_tx_hash: 'c', type: 'timelock', value: scripts[h], bytes: null, size: null }))
      );
    }
    throw new Error(`unexpected request: ${method} ${path}`);
  }) as typeof fetch;

  return { chain, requests, headers, failures, lagging, add, stub, byChainOrder };
}
