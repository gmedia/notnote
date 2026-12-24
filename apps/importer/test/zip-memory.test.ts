import { constants, deflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { buildZip, inspectZip } from './zip-helpers';

const PAGE = 'Home 0123456789abcdef0123456789abcdef.html';
const MEGABYTE = 1024 * 1024;
const MAX_GROWTH_IN_KILOBYTES = 50 * 1024;

it('refuses a page of 200 MB that declares 10 bytes without expanding it', () => {
  const block = deflateRawSync(Buffer.alloc(MEGABYTE), { finishFlush: constants.Z_SYNC_FLUSH });
  const packed = Buffer.concat([...Array<Buffer>(200).fill(block), deflateRawSync('')]);
  const zip = buildZip([{ name: PAGE, packed, size: 10 }]);

  const before = process.resourceUsage().maxRSS;
  const result = inspectZip(zip);
  const growth = process.resourceUsage().maxRSS - before;

  expect(result).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: `Cannot inspect export.zip: the file is incomplete or damaged (${PAGE}), download it again\n`,
  });
  expect(growth).toBeLessThan(MAX_GROWTH_IN_KILOBYTES);
});
