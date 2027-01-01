// The UTF-8 decoder of cloud files against the one it replaced (decodeURIComponent over every byte), and
// against a strict TextDecoder.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { complete, decodingUtf8 } from '../src/sync/merge-format';

/** The decoder before: every byte percent-encoded, then decodeURIComponent; invalid bytes read as nothing. */
function before(bytes: Uint8Array): string {
  try {
    return decodeURIComponent(Array.from(bytes, (b) => '%' + b.toString(16).padStart(2, '0')).join(''));
  } catch {
    return '';
  }
}

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ways = {
  'the new decoder': (bytes: Uint8Array) => complete(decodingUtf8(bytes)) ?? '',
  'a strict TextDecoder, as the old one': (bytes: Uint8Array) => {
    try {
      return strict.decode(bytes);
    } catch {
      return '';
    }
  },
};

function random(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const encode = (text: string) => new TextEncoder().encode(text);

const cases: Uint8Array[] = [
  new Uint8Array(0),
  encode('{"a":"текст ✓ 😀 𝄞"}'),
  Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d), // a byte order mark stays
  Uint8Array.of(0xed, 0xa0, 0x80), // an encoded surrogate
  Uint8Array.of(0xed, 0x9f, 0xbf), // U+D7FF
  Uint8Array.of(0xee, 0x80, 0x80), // U+E000
  Uint8Array.of(0xc0, 0xaf), // overlong
  Uint8Array.of(0xc1, 0xbf),
  Uint8Array.of(0xe0, 0x80, 0xaf),
  Uint8Array.of(0xe0, 0xa0, 0x80),
  Uint8Array.of(0xf0, 0x80, 0x80, 0xaf),
  Uint8Array.of(0xf0, 0x90, 0x80, 0x80), // U+10000
  Uint8Array.of(0xf4, 0x8f, 0xbf, 0xbf), // U+10FFFF
  Uint8Array.of(0xf4, 0x90, 0x80, 0x80), // above U+10FFFF
  Uint8Array.of(0xf5, 0x80, 0x80, 0x80),
  Uint8Array.of(0xff),
  Uint8Array.of(0x80),
  Uint8Array.of(0x7b, 0xd0), // cut off
  Uint8Array.of(0x7b, 0xe2, 0x9c), // cut off
  Uint8Array.of(0x7b, 0xf0, 0x9f, 0x98), // cut off
  Uint8Array.of(0xe2, 0x28, 0xa1),
  Uint8Array.of(0x00, 0x7f),
];
// Every boundary of every length, and a large file that crosses the step size everywhere.
for (const point of [0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xfffd, 0xffff, 0x10000, 0x10ffff]) cases.push(encode(String.fromCodePoint(point)));
const big = encode('{"pages":[' + Array.from({ length: 30000 }, (_, i) => `"стр ${i} ✓ 😀"`).join(',') + ']}');
cases.push(big, big.subarray(0, big.length - 1), big.subarray(0, (1 << 16) + 1), big.subarray(1));

test('the decoder reads every case as the one before did', () => {
  for (const [way, decode] of Object.entries(ways)) {
    for (const bytes of cases) assert.equal(decode(bytes), before(bytes), `${way}: ${bytes.length > 64 ? bytes.length + ' bytes' : hex(bytes)}`);
  }
});

test('random bytes and random text, cut anywhere, read as before', () => {
  const next = random(7);
  const alphabet = ['a', '{', '"', 'ж', '✓', '😀', '𝄞', '\u0000', '\u07ff', '\uffff'];
  for (let n = 0; n < 3000; n++) {
    let bytes: Uint8Array;
    if (n % 3 === 0) bytes = Uint8Array.from({ length: Math.floor(next() * 12) }, () => Math.floor(next() * 256));
    else {
      const text = Array.from({ length: Math.floor(next() * 20) }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
      const whole = encode(text);
      bytes = n % 3 === 1 ? whole : whole.subarray(0, Math.floor(next() * (whole.length + 1)));
      // Now and then one byte changed.
      if (n % 7 === 0 && bytes.length) (bytes = bytes.slice())[Math.floor(next() * bytes.length)] = Math.floor(next() * 256);
    }
    for (const [way, decode] of Object.entries(ways)) assert.equal(decode(bytes), before(bytes), `${way}: ${hex(bytes)}`);
  }
});

test('a large file is decoded in steps of 64 KB', () => {
  let steps = 0;
  const decoding = decodingUtf8(big);
  while (!decoding.next().done) steps++;
  assert.ok(steps >= Math.floor(big.length / 65536) && steps <= Math.ceil(big.length / 65536), `${steps} steps for ${big.length} bytes`);
});
