import { textOf } from './file-blocks.js';
import { imageUrl, readLinkInput } from './links.js';

export const MEDIA_TYPES = ['video', 'audio', 'pdf'] as const;
/** The blocks that show something from an address of the web. */
export type MediaType = (typeof MEDIA_TYPES)[number];

/** The attribute with the text that a user can give the block. */
const TEXT_ATTRIBUTES = { video: 'caption', audio: 'caption', pdf: 'name' } as const;

export const MEDIA_LABELS = { video: 'Video', audio: 'Audio', pdf: 'PDF' } as const;

type Attributes = Readonly<Record<string, unknown>>;

/** What a user typed. */
export interface MediaInput {
  readonly url: string;
  readonly text: string;
}

/** Reads the form of a block. Null if the address is not one of the web. */
export function readMedia(type: MediaType, { url, text }: MediaInput): Attributes | null {
  const src = imageUrl(readLinkInput(url));
  return src === null ? null : { src, [TEXT_ATTRIBUTES[type]]: text.trim() || null };
}

export function mediaText(type: MediaType, attrs: Attributes): string {
  return textOf(attrs, TEXT_ATTRIBUTES[type]).trim();
}

export interface MediaDisplay {
  /** The address that is loaded. Null if the stored one is missing or not one of the web. */
  readonly src: string | null;
  /** The text of the block, or its address. */
  readonly title: string;
  /** What is wrong with the address, or empty. */
  readonly problem: string;
}

export function mediaDisplay(type: MediaType, attrs: Attributes): MediaDisplay {
  const stored = textOf(attrs, 'src').trim();
  const text = mediaText(type, attrs);
  const src = imageUrl(stored);
  if (src !== null) return { src, title: text || src, problem: '' };
  const problem = stored === '' ? 'No address' : `This address cannot be opened: ${stored}`;
  return { src, title: text || MEDIA_LABELS[type], problem };
}

/** The block in a text without formats. */
export function plainMedia(type: MediaType, attrs: Attributes): string {
  return [mediaText(type, attrs), textOf(attrs, 'src')].filter((text) => text !== '').join('\n');
}
