import { describe, expect, it } from 'vitest';
import { createHash } from '../src/import/crypto-shim.js';

describe('browser crypto shim', () => {
  it('hashes UTF-8 strings with SHA-256', () => {
    expect(createHash('sha256').update('abc', 'utf8').digest('hex')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(createHash('sha256').update('', 'utf8').digest('hex')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(
      createHash('sha256')
        .update('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')
        .digest('hex'),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it('hashes bytes, joins chunks and supports base64 and raw digests', () => {
    const fromBytes = createHash('sha256')
      .update(new Uint8Array([0x61]))
      .update(new Uint8Array([0x62, 0x63]))
      .digest('hex');
    expect(fromBytes).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(createHash('sha256').update('abc').digest('base64')).toBe(
      'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=',
    );
    expect(createHash('sha256').update('abc').digest()).toHaveLength(32);
  });

  it('rejects algorithms it does not implement', () => {
    expect(() => createHash('md5')).toThrow(/Unsupported hash algorithm/);
  });
});
