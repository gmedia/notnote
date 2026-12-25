import { findPages, openHtmlExport, reading, resolveLink } from './inspect.js';
import { scanAnchors, type AnchorScan } from './links.js';
import type { ExportFile } from './zip.js';

const HTML_NAME = /\.html$/i;
const TOP_FRAGMENT = /^top$/i;
const NON_LOCAL_BEFORE_HASH = /^(?:\/\/|[a-z][a-z\d+.-]*:)/i;
const TEXT_FRAGMENT_PREFIX = ':~:text=';
const PERCENT = 0x25;

const decoder = new TextDecoder();

export interface BrokenAnchor {
  readonly page: string;
  readonly target: string;
  readonly fragment: string;
}

export interface BrokenAnchors {
  readonly pages: number;
  readonly links: number;
  readonly broken: readonly BrokenAnchor[];
}

interface Candidate {
  readonly target: string;
  readonly fragment: string;
}

export function listBrokenAnchors(path: string): BrokenAnchors {
  const opened = openHtmlExport(path);
  const sources = findPages(opened.counted);
  const htmlFilesByNfc = new Map<string, ExportFile>();
  for (const file of opened.exported) {
    if (HTML_NAME.test(file.name)) {
      htmlFilesByNfc.set(file.name.normalize('NFC'), file);
    }
  }
  const htmlNames = new Set(htmlFilesByNfc.keys());
  const scanCache = new Map<string, AnchorScan>();

  const perPage: Array<{ page: string; candidates: Candidate[] }> = [];
  let links = 0;

  for (const { file } of sources) {
    const page = file.name.normalize('NFC');
    const html = reading(file.name, file.readText);
    const scan = scanAnchors(html);
    scanCache.set(page, scan);

    const seen = new Map<string, Set<string>>();
    const candidates: Candidate[] = [];
    for (const href of scan.hrefs) {
      const hashIndex = href.indexOf('#');
      if (hashIndex === -1) {
        continue;
      }
      const beforeHash = href.slice(0, hashIndex);
      const rawFragment = href.slice(hashIndex + 1);
      if (
        NON_LOCAL_BEFORE_HASH.test(beforeHash) ||
        rawFragment === '' ||
        rawFragment.startsWith(TEXT_FRAGMENT_PREFIX)
      ) {
        continue;
      }

      const target =
        beforeHash === '' || beforeHash.startsWith('?')
          ? page
          : resolveLink(file.name, beforeHash, htmlNames);
      if (!htmlFilesByNfc.has(target)) {
        continue;
      }

      const fragment = decodeFragment(rawFragment);
      let fragments = seen.get(target);
      if (fragments === undefined) {
        fragments = new Set<string>();
        seen.set(target, fragments);
      }
      if (fragments.has(fragment)) {
        continue;
      }
      fragments.add(fragment);
      candidates.push({ target, fragment });
    }

    links += candidates.length;
    perPage.push({ page, candidates });
  }

  const broken: BrokenAnchor[] = [];
  for (const { page, candidates } of perPage) {
    for (const { target, fragment } of candidates) {
      const scan = targetScan(target, htmlFilesByNfc, scanCache);
      if (TOP_FRAGMENT.test(fragment) || scan.ids.has(fragment) || scan.anchorNames.has(fragment)) {
        continue;
      }
      broken.push({ page, target, fragment });
    }
  }
  broken.sort(byPageTargetFragment);

  return { pages: sources.length, links, broken };
}

function targetScan(
  target: string,
  htmlFilesByNfc: ReadonlyMap<string, ExportFile>,
  scanCache: Map<string, AnchorScan>,
): AnchorScan {
  const cached = scanCache.get(target);
  if (cached !== undefined) {
    return cached;
  }
  const file = htmlFilesByNfc.get(target);
  if (file === undefined) {
    throw new Error(`Missing cached target: ${target}`);
  }
  const scan = scanAnchors(reading(file.name, file.readText));
  scanCache.set(target, scan);
  return scan;
}

function decodeFragment(rawFragment: string): string {
  if (!rawFragment.includes('%')) {
    return decoder.decode(Buffer.from(rawFragment, 'utf8'));
  }

  const bytes = Buffer.alloc(Buffer.byteLength(rawFragment, 'utf8'));
  let offset = 0;
  let position = 0;
  while (position < rawFragment.length) {
    if (rawFragment.charCodeAt(position) === PERCENT) {
      const high = hexValue(rawFragment.charCodeAt(position + 1));
      const low = hexValue(rawFragment.charCodeAt(position + 2));
      if (high !== -1 && low !== -1) {
        bytes[offset] = high * 16 + low;
        offset += 1;
        position += 3;
        continue;
      }
      bytes[offset] = PERCENT;
      offset += 1;
      position += 1;
      continue;
    }

    const nextPercent = rawFragment.indexOf('%', position + 1);
    const end = nextPercent === -1 ? rawFragment.length : nextPercent;
    offset += bytes.write(rawFragment.slice(position, end), offset, 'utf8');
    position = end;
  }

  return decoder.decode(bytes.subarray(0, offset));
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return -1;
}

function byPageTargetFragment(a: BrokenAnchor, b: BrokenAnchor): number {
  return (
    compareText(a.page, b.page) ||
    compareText(a.target, b.target) ||
    compareText(a.fragment, b.fragment)
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
