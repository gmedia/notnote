import { describe, expect, it } from 'vitest';
import { detectImageType } from '../src/index';

const bytes = (...parts: readonly (string | readonly number[])[]): Uint8Array =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === 'string' ? [...part].map((char) => char.charCodeAt(0)) : [...part],
    ),
  );

describe('detectImageType', () => {
  it.each([
    ['image/png', bytes([0x89], 'PNG\r\n', [0x1a], '\n', 'more')],
    ['image/jpeg', bytes([0xff, 0xd8, 0xff, 0xe0])],
    ['image/gif', bytes('GIF87a')],
    ['image/gif', bytes('GIF89a', [1, 0])],
    ['image/webp', bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 ')],
    ['image/avif', bytes([0, 0, 0, 28], 'ftypavif', [0, 0, 0, 0], 'mif1miaf')],
    ['image/avif', bytes([0, 0, 0, 24], 'ftypmif1', [0, 0, 0, 0], 'miafavif')],
  ])('finds %s', (type, head) => {
    expect(detectImageType(head)).toBe(type);
  });

  it.each([
    ['nothing', bytes()],
    ['an SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg">')],
    ['HTML', bytes('<!doctype html><script>alert(1)</script>')],
    ['a PDF', bytes('%PDF-1.7')],
    ['a bitmap', bytes('BM', [1, 2, 3, 4])],
    ['a part of a PNG', bytes([0x89], 'PNG')],
    ['a WAV sound', bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt ')],
    ['a video', bytes([0, 0, 0, 24], 'ftypisom', [0, 0, 0, 0], 'isommp42')],
    ['a brand after the end of its box', bytes([0, 0, 0, 16], 'ftypisom', [0, 0, 0, 0], 'avif')],
    ['HTML with an image behind it', bytes('<html>', [0x89], 'PNG\r\n', [0x1a], '\n')],
  ])('does not take %s for an image', (_name, head) => {
    expect(detectImageType(head)).toBeNull();
  });

  it('reads a view into a larger buffer', () => {
    const whole = bytes('xxxx', [0, 0, 0, 16], 'ftypavif', [0, 0, 0, 0]);
    expect(detectImageType(whole.subarray(4))).toBe('image/avif');
  });
});
