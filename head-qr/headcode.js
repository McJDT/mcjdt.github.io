/**
 * Head drawing code: 942 LEDs, 16 colors, small enough for one QR code.
 * Shared by the drawing page (head-qr/) and the head's apply page (eye-pi2/web/q.html).
 * Keep both copies identical: eye-pi2/web/headcode.js is a copy of this file.
 *
 * Bytes, then base64url:
 *   [format]  1 = plain, 2 = deflate-raw of everything after this byte
 *   [count lo][count hi]  number of LEDs
 *   [brightness]  0 = keep the head's brightness, else 1..100
 *   [colors]  palette size, 1..16
 *   colors x [r][g][b]
 *   ceil(count / 2) bytes: one 4-bit palette index per LED, low half first
 */
(function (global) {
  const MAX_COLORS = 16;

  function toB64url(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromB64url(text) {
    const clean = String(text).trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]*$/.test(clean)) throw new Error('not a head code');
    let bin;
    try { bin = atob(clean + '='.repeat((4 - (clean.length % 4)) % 4)); }
    catch (e) { throw new Error('code is cut off or damaged'); }
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function pipe(bytes, stream) {
    const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await res.arrayBuffer());
  }
  const canDeflate = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

  function pack(indices, palette, brightness) {
    const count = indices.length;
    const colors = Math.max(1, Math.min(MAX_COLORS, palette.length));
    const body = new Uint8Array(4 + colors * 3 + Math.ceil(count / 2));
    body[0] = count & 255;
    body[1] = count >> 8;
    body[2] = Math.max(0, Math.min(100, Math.round(brightness || 0)));
    body[3] = colors;
    for (let c = 0; c < colors; c += 1) body.set(palette[c].map((v) => Math.max(0, Math.min(255, v | 0))), 4 + c * 3);
    const at = 4 + colors * 3;
    for (let i = 0; i < count; i += 1) {
      const k = Math.min(colors - 1, indices[i] & 15);
      body[at + (i >> 1)] |= i & 1 ? k << 4 : k;
    }
    return body;
  }

  /** indices: one palette slot per LED. Returns the shortest code. */
  async function encode(indices, palette, brightness) {
    const body = pack(indices, palette, brightness);
    let best = new Uint8Array(body.length + 1);
    best[0] = 1;
    best.set(body, 1);
    if (canDeflate()) {
      try {
        const z = await pipe(body, new CompressionStream('deflate-raw'));
        if (z.length + 1 < best.length) {
          best = new Uint8Array(z.length + 1);
          best[0] = 2;
          best.set(z, 1);
        }
      } catch (e) {
        /* plain code still works */
      }
    }
    return toB64url(best);
  }

  /** Accepts the bare code, "D2H:" + code, or any link ending in #code. */
  async function decode(text) {
    let code = String(text || '').trim();
    if (code.includes('#')) code = code.slice(code.lastIndexOf('#') + 1);
    if (/^D2H:/i.test(code)) code = code.slice(4);
    const raw = fromB64url(code);
    if (raw.length < 6) throw new Error('code is too short');
    let body = raw.subarray(1);
    if (raw[0] === 2) {
      if (!canDeflate()) throw new Error('this browser cannot unpack compressed codes; update it');
      try { body = await pipe(body, new DecompressionStream('deflate-raw')); }
      catch (e) { throw new Error('code is cut off or damaged'); }
    } else if (raw[0] !== 1) {
      throw new Error('unknown code version ' + raw[0]);
    }
    const count = body[0] | (body[1] << 8);
    const brightness = body[2];
    const colors = body[3];
    if (!count || colors < 1 || colors > MAX_COLORS || brightness > 100) throw new Error('not a head code');
    const at = 4 + colors * 3;
    if (body.length !== at + Math.ceil(count / 2)) throw new Error('code is damaged (wrong length)');
    const palette = [];
    for (let c = 0; c < colors; c += 1) palette.push([body[4 + c * 3], body[5 + c * 3], body[6 + c * 3]]);
    const indices = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) {
      const k = i & 1 ? body[at + (i >> 1)] >> 4 : body[at + (i >> 1)] & 15;
      if (k >= colors) throw new Error('code is damaged (bad color)');
      indices[i] = k;
    }
    return { count, brightness, palette, indices };
  }

  /** count x 3 RGB bytes, the format the head's /api/head/frame takes. */
  function toFrame(drawing) {
    const out = new Uint8Array(drawing.count * 3);
    for (let i = 0; i < drawing.count; i += 1) out.set(drawing.palette[drawing.indices[i]], i * 3);
    return out;
  }

  global.HeadCode = { MAX_COLORS, encode, decode, toFrame, canDeflate };
})(window);
