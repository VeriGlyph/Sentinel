/**
 * Minimal CBOR walker that returns byte spans of items inside a buffer without decoding and re-encoding,
 * so a transaction body can be hashed exactly as it appears on chain.
 */
export type Span = [start: number, end: number];

interface Head {
  mt: number;
  value: number; // -1 for an indefinite length
  len: number;
}

function head(buf: Buffer, off: number): Head {
  if (off >= buf.length) throw new Error(`CBOR item at ${off} runs past the end of a ${buf.length}-byte buffer`);
  const ib = buf[off];
  const mt = ib >> 5;
  const ai = ib & 31;
  if (ai < 24) return { mt, value: ai, len: 1 };
  if (ai === 24) return { mt, value: buf.readUInt8(off + 1), len: 2 };
  if (ai === 25) return { mt, value: buf.readUInt16BE(off + 1), len: 3 };
  if (ai === 26) return { mt, value: buf.readUInt32BE(off + 1), len: 5 };
  if (ai === 27) return { mt, value: Number(buf.readBigUInt64BE(off + 1)), len: 9 };
  if (ai === 31) return { mt, value: -1, len: 1 };
  throw new Error(`bad CBOR additional info ${ai} at ${off}`);
}

/** End offset of the item starting at off. */
export function skip(buf: Buffer, off: number): number {
  const { mt, value, len } = head(buf, off);
  let p = off + len;
  if (mt === 0 || mt === 1 || mt === 7) return p;
  if (mt === 6) return skip(buf, p);
  if (mt === 2 || mt === 3) {
    if (value === -1) {
      while (buf[p] !== 0xff) p = skip(buf, p);
      return p + 1;
    }
    return p + value;
  }
  if (value === -1) {
    while (buf[p] !== 0xff) p = skip(buf, p);
    return p + 1;
  }
  for (let i = 0, n = mt === 5 ? value * 2 : value; i < n; i++) p = skip(buf, p);
  return p;
}

/** Spans of the elements of the array starting at off. */
export function arrayItems(buf: Buffer, off: number): Span[] {
  const { mt, value, len } = head(buf, off);
  if (mt !== 4) throw new Error(`not an array at ${off}`);
  const out: Span[] = [];
  let p = off + len;
  for (let i = 0; value === -1 ? buf[p] !== 0xff : i < value; i++) {
    const e = skip(buf, p);
    out.push([p, e]);
    p = e;
  }
  return out;
}

/** Key and value spans of the map starting at off. */
export function mapEntries(buf: Buffer, off: number): { key: Span; value: Span }[] {
  const { mt, value, len } = head(buf, off);
  if (mt !== 5) throw new Error(`not a map at ${off}`);
  const out: { key: Span; value: Span }[] = [];
  let p = off + len;
  for (let i = 0; value === -1 ? buf[p] !== 0xff : i < value; i++) {
    const ke = skip(buf, p);
    const ve = skip(buf, ke);
    out.push({ key: [p, ke], value: [ke, ve] });
    p = ve;
  }
  return out;
}

const hex = (buf: Buffer, [s, e]: Span) => buf.subarray(s, e).toString('hex');

/** Offset of the metadata map inside an auxiliary data item (Shelley map, Allegra/Mary array, Alonzo tag 259). */
function metadataMapOffset(buf: Buffer, [s]: Span): number | null {
  const h = head(buf, s);
  if (h.mt === 5) return s;
  if (h.mt === 4) return arrayItems(buf, s)[0][0];
  if (h.mt === 6 && h.value === 259) {
    const entry = mapEntries(buf, s + h.len).find((e) => hex(buf, e.key) === '00');
    return entry ? entry.value[0] : null;
  }
  throw new Error('unrecognised auxiliary data shape');
}

/** Spans of the transaction body and of the value stored under metadata label `label`, as they appear in the transaction. */
export function txBodyAndLabelValue(txCbor: Buffer, label: number): { body: Span; labelValue: Span | null } {
  const top = arrayItems(txCbor, 0);
  const aux = top.length === 4 ? top[3] : top[2];
  const mdOff = metadataMapOffset(txCbor, aux);
  const labelKey = Buffer.from(encodeUint(label)).toString('hex');
  const entry =
    mdOff === null ? undefined : mapEntries(txCbor, mdOff).find((e) => hex(txCbor, e.key) === labelKey);
  return { body: top[0], labelValue: entry ? entry.value : null };
}

function encodeUint(n: number): number[] {
  if (n < 24) return [n];
  if (n < 256) return [0x18, n];
  if (n < 65536) return [0x19, n >> 8, n & 255];
  throw new Error('label too large');
}
