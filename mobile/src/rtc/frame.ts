// Data channel framing. Control messages are plain JSON strings. A message that carries bytes (video chunks) is sent as ONE
// binary frame:  [4 bytes little-endian header length][header JSON (UTF-8)][raw bytes]
// The decoded object is the header with `data: ArrayBuffer` added, so handlers see the same shape the web app's PeerJS path
// delivered (`{ type: 'vid-chunk', id, i, data }`).

export type Frame = { type: string; [k: string]: any };

function utf8Encode(s: string): Uint8Array {
  // Hermes has TextEncoder; keep a tiny fallback for safety.
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c >= 0xd800 && c < 0xdc00) {
      const d = s.charCodeAt(++i);
      c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

function utf8Decode(b: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(b);
  let s = '';
  for (let i = 0; i < b.length; ) {
    const c = b[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (b[i++] & 63));
    else if (c < 0xf0) s += String.fromCharCode(((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63));
    else {
      const cp = ((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
      s += String.fromCodePoint(cp);
    }
  }
  return s;
}

export function encodeFrame(header: Frame, data: ArrayBuffer): ArrayBuffer {
  const h = utf8Encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + data.byteLength);
  new DataView(out.buffer).setUint32(0, h.length, true);
  out.set(h, 4);
  out.set(new Uint8Array(data), 4 + h.length);
  return out.buffer;
}

export function decodeFrame(buf: ArrayBuffer | ArrayBufferView): Frame & { data: ArrayBuffer } {
  const u8 = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array((buf as ArrayBufferView).buffer, (buf as ArrayBufferView).byteOffset, (buf as ArrayBufferView).byteLength);
  const len = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true);
  const header = JSON.parse(utf8Decode(u8.subarray(4, 4 + len)));
  const data = u8.slice(4 + len).buffer;
  return { ...header, data };
}
