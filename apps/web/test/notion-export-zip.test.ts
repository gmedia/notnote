import { describe, expect, it } from 'vitest';
import { ZipFormatError, readZipEntries } from '../src/import/zip.js';
import { buildZip } from './helpers/zip-fixture.js';

function decodeEntries(entries: readonly { path: string; data: Uint8Array }[]) {
  return entries.map(({ path, data }) => [path, new TextDecoder().decode(data)]);
}

describe('readZipEntries', () => {
  it('reads stored (0) and deflate-raw (8) entries and uses local header lengths for data start', async () => {
    const zip = buildZip([
      { path: 'Stored <id>.md', data: '# Stored\n\nhello stored', method: 0 },
      {
        path: 'Folder/Deflated ✓ <id>.md',
        data: '# Deflated\n\n' + 'repeated content '.repeat(50),
        method: 8,
        localExtra: Uint8Array.from([1, 2, 3, 4, 5, 6, 7]),
        centralExtra: Uint8Array.from([9, 9]),
      },
    ]);
    const entries = await readZipEntries(zip);
    expect(entries.map(({ path }) => path)).toEqual([
      'Stored <id>.md',
      'Folder/Deflated ✓ <id>.md',
    ]);
    expect(new TextDecoder().decode(entries[0]?.data)).toBe('# Stored\n\nhello stored');
    expect(new TextDecoder().decode(entries[1]?.data)).toBe(
      '# Deflated\n\n' + 'repeated content '.repeat(50),
    );
  });

  it('handles a Uint8Array view with a non-zero byteOffset', async () => {
    const zip = buildZip([{ path: 'A.md', data: 'alpha body', method: 0 }]);
    const padded = new Uint8Array(zip.byteLength + 19);
    padded.set(zip, 11);
    const view = padded.subarray(11, 11 + zip.byteLength);
    expect(view.byteOffset).toBe(11);
    const entries = await readZipEntries(view);
    expect(decodeEntries(entries)).toEqual([['A.md', 'alpha body']]);
  });

  it('skips directory entries, __MACOSX entries and .DS_Store files', async () => {
    const zip = buildZip([
      { path: 'Folder/', data: '', method: 0 },
      { path: '__MACOSX/Folder/._Page.md', data: 'mac metadata', method: 8 },
      { path: 'Folder/__MACOSX/x', data: 'nested mac metadata', method: 0 },
      { path: '.DS_Store', data: 'ds', method: 0 },
      { path: 'Folder/.DS_Store', data: 'ds2', method: 0 },
      { path: 'Real Page 0123456789abcdef0123456789abcdef.md', data: 'real text', method: 8 },
    ]);
    const entries = await readZipEntries(zip);
    expect(decodeEntries(entries)).toEqual([
      ['Real Page 0123456789abcdef0123456789abcdef.md', 'real text'],
    ]);
  });

  it('rejects non-zip bytes, missing EOCD and bad central/local signatures', async () => {
    await expect(readZipEntries(new Uint8Array(0))).rejects.toBeInstanceOf(ZipFormatError);
    await expect(readZipEntries(new TextEncoder().encode('not a zip file at all'))).rejects.toThrow(
      /ZIP/i,
    );

    const zip = buildZip([{ path: 'A.md', data: 'hello', method: 0 }]);
    const buf = Buffer.from(zip);
    const cdIndex = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdIndex).toBeGreaterThan(0);
    buf[cdIndex] = 0x00;
    await expect(readZipEntries(buf)).rejects.toThrow(/central directory/i);

    const localBuf = Buffer.from(zip);
    localBuf[0] = 0x00;
    await expect(readZipEntries(localBuf)).rejects.toThrow(/local header|damaged/i);
  });

  it('rejects ZIP64 EOCD fields and a ZIP64 locator before EOCD', async () => {
    const zip = buildZip([{ path: 'A.md', data: 'hello', method: 8 }]);
    const patched = Buffer.from(zip);
    const eocdIndex = patched.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(eocdIndex).toBeGreaterThan(0);
    patched.writeUInt16LE(0xffff, eocdIndex + 10);
    await expect(readZipEntries(patched)).rejects.toThrow(/ZIP64/);

    const patchedOffset = Buffer.from(zip);
    patchedOffset.writeUInt32LE(0xffffffff, eocdIndex + 16);
    await expect(readZipEntries(patchedOffset)).rejects.toThrow(/ZIP64/);

    await expect(
      readZipEntries(
        buildZip([{ path: 'A.md', data: 'x' }], {
          prependZip64Locator: true,
        }),
      ),
    ).rejects.toThrow(/ZIP64/);
  });

  it('rejects multi-disk archives in EOCD disk fields', async () => {
    await expect(
      readZipEntries(buildZip([{ path: 'A.md', data: 'x' }], { diskNumber: 1 })),
    ).rejects.toThrow(/multi-disk/i);
    await expect(
      readZipEntries(buildZip([{ path: 'A.md', data: 'x' }], { cdDisk: 2 })),
    ).rejects.toThrow(/multi-disk/i);
  });

  it('rejects entries on another disk and mismatched disk entry counts', async () => {
    await expect(
      readZipEntries(buildZip([{ path: 'A.md', data: 'x' }], { diskStart: 1 })),
    ).rejects.toThrow(/multi-disk/i);
    const buf = Buffer.from(buildZip([{ path: 'A.md', data: 'x' }]));
    const eocdIndex = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    buf.writeUInt16LE(0, eocdIndex + 8);
    await expect(readZipEntries(buf)).rejects.toThrow(/multi-disk/i);
  });

  it('rejects encrypted entries by central or local flag bit 0', async () => {
    await expect(
      readZipEntries(buildZip([{ path: 'A.md', data: 'secret', flags: 1 }])),
    ).rejects.toThrow(/encrypt/i);
    await expect(
      readZipEntries(buildZip([{ path: 'A.md', data: 'secret', localFlags: 1 }])),
    ).rejects.toThrow(/encrypt/i);
  });

  it('rejects entries and totals above byte limits and forged expansion sizes', async () => {
    const zip = buildZip([
      { path: 'Big.md', data: 'x'.repeat(4096), method: 8 },
      { path: 'Other.md', data: 'y'.repeat(4096), method: 8 },
    ]);
    await expect(readZipEntries(zip, { maxEntryBytes: 1024 })).rejects.toThrow(/larger than/i);
    await expect(readZipEntries(zip, { maxTotalBytes: 5000 })).rejects.toThrow(
      /uncompressed size limit|uncompressed ZIP/i,
    );

    // Forged header claims tiny size, but deflate stream expands past the per-entry cap.
    const forged = Buffer.from(
      buildZip([{ path: 'Bomb.md', data: 'z'.repeat(200_000), method: 8 }]),
    );
    const centralIndex = forged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    forged.writeUInt32LE(10, centralIndex + 24);
    await expect(readZipEntries(forged, { maxEntryBytes: 1024 })).rejects.toThrow(
      /larger than|expands beyond/i,
    );
  });

  it('rejects archives with more entries than the limit', async () => {
    const zip = buildZip([
      { path: '1.md', data: '1' },
      { path: '2.md', data: '2' },
    ]);
    await expect(readZipEntries(zip, { maxEntries: 1 })).rejects.toThrow(/too many entries/i);
  });

  it('rejects unsupported compression methods and truncated data', async () => {
    const bzip2 = Buffer.from(buildZip([{ path: 'A.md', data: 'x', method: 0 }]));
    const centralIndex = bzip2.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bzip2.writeUInt16LE(12, centralIndex + 10);
    await expect(readZipEntries(bzip2)).rejects.toThrow(/method 12/);

    const truncated = buildZip([{ path: 'A.md', data: 'hello world', method: 8 }]).slice(0, 40);
    await expect(readZipEntries(truncated)).rejects.toBeInstanceOf(ZipFormatError);
  });
});
