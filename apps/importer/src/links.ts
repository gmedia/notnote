import type { NotionBlockType } from '@notnote/notion-import';

export const RELATION_TYPE = 'relation';

const TAG_START = /<\/?[a-z]/iy;
const TAG_NAME = /[^\t\n\f\r />]*/y;
const SPACES = /[\t\n\f\r ]*/y;
const ATTRIBUTE_GAP = /[\t\n\f\r /]*/y;
const ATTRIBUTE_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y;
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;
const EMPTY_COMMENT = /<!---?>/y;
const COMMENT_END = /--!?>/g;
const DECLARATION_START = /<[!?/]/y;
const DECLARATION_END = />/g;

const TEXT_ONLY_ELEMENT_ENDS: ReadonlyMap<string, RegExp> = new Map(
  ['script', 'style', 'title', 'textarea'].map((name) => [
    name,
    new RegExp(`</${name}[\\t\\n\\f\\r />]`, 'gi'),
  ]),
);

const ENTITY = /&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos|nbsp));/gi;
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
]);
const REPLACEMENT_CHARACTER = '\ufffd';
const MAX_CODE_POINT = 0x10ffff;

const NOT_LOCAL = /^(?:$|#|\/\/|[a-z][a-z\d+.-]*:)/i;
const HTTPS = /^https:/i;
const HTTP_OR_HTTPS = /^https?:/i;
const WEBSITE_START = /^https?:\/\//i;
const NOTION_FILE_HOSTS: ReadonlySet<string> = new Set(['file.notion.so', 'file.notion.com']);
const NOTION_BUCKET_HOST_START = 'prod-files-secure.s3.';
const NOTION_BUCKET_PATH_START = '/secure.notion-static.com/';
const AMAZON_HOST_END = '.amazonaws.com';
const NOTION_PAGE_HOSTS: ReadonlySet<string> = new Set([
  'www.notion.so',
  'notion.so',
  'app.notion.com',
]);
const NOTION_PAGE_PATH_END = /[/-]([\da-f]{32}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/*$/i;

const QUERY_OR_FRAGMENT = /[?#]/;
const PAGE_FILE_END = /^([\da-f]{32})\.html$/i;
const PAGE_FILE_END_LENGTH = 37;

const CLASS_SEPARATOR = /[\t\n\f\r ]+/;
const HIGHLIGHT_PREFIX = 'highlight-';
const DEFAULT_COLORS: ReadonlySet<string> = new Set(['default', 'default_background', '']);
const LINK_END = /<\/link[\t\n\f\r />]/gi;
const PAGE_BODY_CLASS = 'page-body';
const PROPERTIES_CLASS = 'properties';
const PROPERTY_ROW_CLASS = /^property-row-(.+)$/s;
const SOURCE_CLASS = 'source';
const PERSON_CLASS = 'user';
const AVATAR_CLASS = 'user-icon';
const LINK_TO_PAGE_CLASS = 'link-to-page';
const STRUCTURE_TABLE_CLASSES: ReadonlySet<string> = new Set([
  'collection-content',
  PROPERTIES_CLASS,
]);
const LEFT_OUT_ELEMENTS: ReadonlySet<string> = new Set(['style', 'script', 'link']);
const LEFT_OUT_SPAN_CLASSES: ReadonlySet<string> = new Set(['katex-html', AVATAR_CLASS]);
const TICK_CLASSES: ReadonlySet<string> = new Set(['checkbox-on', 'checkbox-off']);
const BLOCK_CLASSES: ReadonlyMap<string, NotionBlockType> = new Map<string, NotionBlockType>([
  ['bookmark', 'bookmark'],
  ['callout', 'callout'],
  ['code', 'code'],
  ['column-list', 'column_list'],
  ['equation', 'equation'],
  ['simple-table', 'table'],
  ['tab', 'tab'],
  ['table_of_contents', 'table_of_contents'],
  ['to-do-list', 'to_do'],
  ['toggle', 'toggle'],
]);

const FIDELITY_BLOCK_CLASSES: ReadonlyMap<string, NotionBlockType> = new Map<
  string,
  NotionBlockType
>([
  ['bookmark', 'bookmark'],
  ['callout', 'callout'],
  ['code', 'code'],
  ['column-list', 'column_list'],
  ['equation', 'equation'],
  ['simple-table', 'table'],
  ['tab', 'tab'],
  ['table_of_contents', 'table_of_contents'],
  ['to-do-list', 'to_do'],
  ['toggle', 'toggle'],
  ['link-to-page', 'link_to_page'],
  ['image', 'image'],
  ['video', 'video'],
  ['audio', 'audio'],
  ['file', 'file'],
  ['pdf', 'pdf'],
  ['embed', 'embed'],
  ['bulleted-list', 'bulleted_list_item'],
  ['numbered-list', 'numbered_list_item'],
]);
const FIDELITY_TAG_BLOCKS: ReadonlyMap<string, NotionBlockType> = new Map<string, NotionBlockType>([
  ['p', 'paragraph'],
  ['h1', 'heading_1'],
  ['h2', 'heading_2'],
  ['h3', 'heading_3'],
  ['h4', 'heading_4'],
  ['blockquote', 'quote'],
  ['hr', 'divider'],
  ['pre', 'code'],
  ['ul', 'bulleted_list_item'],
  ['ol', 'numbered_list_item'],
  ['table', 'table'],
  ['tr', 'table_row'],
  ['video', 'video'],
  ['audio', 'audio'],
]);
const FIDELITY_INLINE_ELEMENTS: ReadonlySet<string> = new Set([
  'span',
  'a',
  'strong',
  'em',
  'b',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'big',
  'sub',
  'sup',
  'code',
  'kbd',
  'samp',
  'var',
  'abbr',
  'cite',
  'q',
  'dfn',
  'time',
  'data',
  'br',
  'wbr',
  'img',
  'picture',
  'source',
  'input',
  'button',
  'select',
  'option',
  'optgroup',
  'textarea',
  'fieldset',
  'output',
  'progress',
  'meter',
  'datalist',
  'label',
]);
const FIDELITY_VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const FIDELITY_IGNORED_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'title',
  'textarea',
  'link',
]);
const FIDELITY_WRAPPER_ELEMENTS: ReadonlySet<string> = new Set([
  'summary',
  'thead',
  'tbody',
  'tfoot',
  'td',
  'th',
  'details',
  'footer',
  'figcaption',
]);
const FIDELITY_WRAPPER_DIV_CLASSES: ReadonlySet<string> = new Set([
  'column',
  'indented',
  'source',
  'equation-container',
  'bookmark-info',
  'bookmark-text',
  'bookmark-href',
]);
const FIDELITY_SKIPPED_ELEMENTS: ReadonlySet<string> = new Set(['header']);
const FIDELITY_SVG_MATH_ELEMENTS: ReadonlySet<string> = new Set(['svg', 'math']);
const FIDELITY_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export interface CountedBlock {
  readonly type: NotionBlockType;
  readonly id: string;
  readonly element: string;
  readonly classes: readonly string[];
}

type FoundBlockType = NotionBlockType | PendingFigure;

interface FoundBlock extends Omit<CountedBlock, 'type'> {
  readonly type: FoundBlockType;
}

interface FidelityScan {
  readonly blocks: readonly FoundBlock[];
  readonly types: readonly FoundBlockType[];
}

interface PendingFigure {
  bookmark: boolean;
  media: boolean;
  readonly blockDepth: number;
}

interface OpenElement {
  readonly name: string;
  readonly pageBody: boolean;
  readonly skip: boolean;
  readonly inlineContainer: boolean;
  readonly figure: PendingFigure | undefined;
  readonly countedBlock: boolean;
}

export interface NotionPageLink {
  readonly id: string;
  readonly address: string;
}

export interface Links {
  readonly local: readonly string[];
  readonly expiring: readonly string[];
  readonly notionPages: readonly NotionPageLink[];
}

export interface PropertyRow {
  readonly name: string;
  readonly type: string;
  readonly linkedIds: readonly string[];
}

export type ContentPiece = readonly [kind: 'text' | 'address' | 'tick', value: string];

export interface FormattingColor {
  readonly name: string;
  readonly count: number;
}

export interface FormattingCounts {
  readonly bold: number;
  readonly italic: number;
  readonly strikethrough: number;
  readonly underline: number;
  readonly code: number;
  readonly colors: readonly FormattingColor[];
}

export interface Equation {
  readonly kind: 'block' | 'inline';
  readonly latex: string;
}

type EquationKind = Equation['kind'];

interface ActiveEquation {
  readonly kind: EquationKind;
  found: boolean;
  latex: string;
}

interface AnnotationCollection {
  readonly owner: ActiveEquation;
  text: string;
  textStart: number;
}

interface EquationElement {
  readonly name: string;
  readonly container: ActiveEquation | undefined;
  readonly annotation: AnnotationCollection | undefined;
}

type FormattingMark = Exclude<keyof FormattingCounts, 'colors'>;

const FORMATTING_MARKS: ReadonlyMap<string, FormattingMark> = new Map([
  ['strong', 'bold'],
  ['em', 'italic'],
  ['s', 'strikethrough'],
  ['del', 'strikethrough'],
  ['u', 'underline'],
  ['code', 'code'],
]);

interface Tag {
  readonly name: string;
  readonly isStartTag: boolean;
  readonly links: readonly string[];
  readonly href: string | undefined;
  readonly classNames: string;
  readonly id: string;
  readonly dataColor: string | undefined;
  readonly anchorName: string | undefined;
  readonly end: number;
}

export interface AnchorScan {
  readonly hrefs: readonly string[];
  readonly ids: ReadonlySet<string>;
  readonly anchorNames: ReadonlySet<string>;
}

interface Markup {
  readonly tag: Tag | undefined;
  readonly start: number;
  readonly end: number;
}

interface StartTag extends Tag {
  readonly textEnd: number | undefined;
}

export function findTitle(html: string): string | undefined {
  for (const { name, end, textEnd } of startTags(html)) {
    if (name === 'body') {
      return undefined;
    }
    if (name === 'title') {
      return textEnd === undefined ? undefined : decodeEntities(html.slice(end, textEnd));
    }
  }
  return undefined;
}

export function findPropertyRows(html: string): PropertyRow[] {
  const rows: PropertyRow[] = [];
  let isInTable = false;
  let isInRelation = false;
  let isInCell = false;
  let type: string | undefined;
  let name: string | undefined;
  let linkedIds: string[] = [];
  let textStart = 0;

  for (const { tag, start, end } of markup(html)) {
    if (name !== undefined) {
      name += decodeEntities(html.slice(textStart, start));
      textStart = end;
    }
    if (tag === undefined) {
      continue;
    }

    const classes = tag.classNames === '' ? [] : tag.classNames.split(CLASS_SEPARATOR);
    if (tag.isStartTag && classes.includes(PAGE_BODY_CLASS)) {
      break;
    }
    if (!isInTable) {
      isInTable = tag.isStartTag && tag.name === 'table' && classes.includes(PROPERTIES_CLASS);
    } else if (tag.name === 'table' && !tag.isStartTag) {
      break;
    } else if (tag.name === 'tr') {
      type = tag.isStartTag ? propertyType(classes) : undefined;
      name = undefined;
      linkedIds = [];
      isInRelation = type === RELATION_TYPE;
      isInCell = false;
    } else if (tag.name === 'td') {
      isInCell = tag.isStartTag;
    } else if (tag.name === 'th') {
      isInCell &&= !tag.isStartTag;
      if (tag.isStartTag && type !== undefined && name === undefined) {
        name = '';
        textStart = end;
      } else if (!tag.isStartTag && type !== undefined && name !== undefined) {
        rows.push({ name: name.trim(), type, linkedIds });
        type = undefined;
        name = undefined;
      }
    } else if (isInRelation && isInCell && tag.name === 'a' && tag.isStartTag) {
      const id = tag.href === undefined ? undefined : relatedPageId(decodeEntities(tag.href));
      if (id !== undefined) {
        linkedIds.push(id);
      }
    }
  }
  return rows;
}

function propertyType(classes: readonly string[]): string | undefined {
  for (const className of classes) {
    const type = PROPERTY_ROW_CLASS.exec(className)?.[1];
    if (type !== undefined) {
      return type;
    }
  }
  return undefined;
}

export function findEmbedHosts(html: string): string[] {
  const hosts: string[] = [];
  let isInSource = false;

  for (const { tag } of markup(html)) {
    if (tag?.name === 'div') {
      isInSource = tag.isStartTag && tag.classNames.split(CLASS_SEPARATOR).includes(SOURCE_CLASS);
    } else if (isInSource && tag?.name === 'a' && tag.isStartTag && tag.href !== undefined) {
      const host = embedHost(decodeEntities(tag.href));
      if (host !== undefined) {
        hosts.push(host);
      }
    }
  }
  return hosts;
}

function embedHost(address: string): string | undefined {
  if (!WEBSITE_START.test(address) || !URL.canParse(address)) {
    return undefined;
  }
  const { host, pathname } = new URL(address);
  return HTTPS.test(address) && isNotionFile(host, pathname) ? undefined : host;
}

export function findPeople(html: string): string[] {
  const people: string[] = [];
  let openSpans = 0;
  let avatarSpan: number | undefined;
  let text = '';
  let textStart = 0;

  for (const { tag, start, end } of markup(html)) {
    if (openSpans > 0) {
      if (avatarSpan === undefined) {
        text += decodeEntities(html.slice(textStart, start));
      }
      textStart = end;
    }
    if (tag?.name !== 'span') {
      continue;
    }

    if (tag.isStartTag) {
      const classes = tag.classNames.split(CLASS_SEPARATOR);
      if (openSpans > 0) {
        openSpans += 1;
        if (avatarSpan === undefined && classes.includes(AVATAR_CLASS)) {
          avatarSpan = openSpans;
        }
      } else if (classes.includes(PERSON_CLASS)) {
        openSpans = 1;
        text = '';
        textStart = end;
      }
    } else if (openSpans > 0) {
      if (avatarSpan === openSpans) {
        avatarSpan = undefined;
      }
      openSpans -= 1;
      const name = openSpans === 0 ? text.trim().replace(/^@/, '') : '';
      if (name !== '') {
        people.push(name);
      }
    }
  }
  return people;
}

export function findContent(html: string): ContentPiece[] {
  const pieces: ContentPiece[] = [];
  const openSpans: (number | undefined)[] = [];
  let text = '';
  let textStart = 0;

  const endText = (): void => {
    if (text !== '') {
      pieces.push(['text', text]);
      text = '';
    }
  };

  for (const { tag, start, end } of markup(html)) {
    text += decodeEntities(html.slice(textStart, start));
    if (tag === undefined || LEFT_OUT_ELEMENTS.has(tag.name)) {
      textStart = end === -1 ? html.length : end;
      continue;
    }
    endText();
    textStart = tag.end;

    if (!tag.isStartTag) {
      const keptPieces = tag.name === 'span' ? openSpans.pop() : undefined;
      if (keptPieces !== undefined) {
        pieces.length = keptPieces;
      }
      continue;
    }

    const classes = tag.classNames.split(CLASS_SEPARATOR);
    if (tag.name === 'span') {
      const isLeftOut = classes.some((className) => LEFT_OUT_SPAN_CLASSES.has(className));
      openSpans.push(isLeftOut ? pieces.length : undefined);
    }
    for (const className of classes) {
      if (TICK_CLASSES.has(className)) {
        pieces.push(['tick', className]);
      }
    }
    if (tag.name !== 'img' || !classes.includes(AVATAR_CLASS)) {
      for (const link of tag.links) {
        pieces.push(['address', withoutSignature(decodeEntities(link))]);
      }
    }
  }
  text += decodeEntities(html.slice(textStart));
  endText();
  return pieces;
}

export function findEquations(html: string): Equation[] {
  const equations: Equation[] = [];
  const stack: EquationElement[] = [];
  let active: ActiveEquation | undefined;
  let collecting: AnnotationCollection | undefined;

  for (const { tag, start, end } of markup(html)) {
    if (collecting !== undefined && start > collecting.textStart) {
      collecting.text += decodeEntities(html.slice(collecting.textStart, start));
    }

    if (tag === undefined) {
      if (collecting !== undefined) {
        collecting.textStart = end === -1 ? html.length : end;
      }
      continue;
    }

    if (!tag.isStartTag) {
      const index = lastOpenIndex(stack, tag.name);
      while (index !== -1 && stack.length > index) {
        const frame = stack.pop();
        if (frame === undefined) {
          break;
        }
        if (collecting !== undefined && frame.annotation === collecting) {
          collecting.owner.found = true;
          collecting.owner.latex = collecting.text;
          collecting = undefined;
        }
        if (active !== undefined && frame.container === active) {
          if (active.found) {
            equations.push({ kind: active.kind, latex: active.latex });
          }
          active = undefined;
        }
      }
      if (collecting !== undefined) {
        collecting.textStart = tag.end;
      }
      continue;
    }

    const selfClosing = html.charAt(tag.end - 2) === '/';
    const isVoid = FIDELITY_VOID_ELEMENTS.has(tag.name) || selfClosing;
    let textStart = tag.end;
    if (TEXT_ONLY_ELEMENT_ENDS.has(tag.name)) {
      textStart = end === -1 ? html.length : end;
    }

    let container: ActiveEquation | undefined;
    const kind = equationKind(tag);
    if (kind !== undefined && active === undefined && !isVoid) {
      container = { kind, found: false, latex: '' };
      active = container;
    }

    if (
      tag.name === 'annotation' &&
      active !== undefined &&
      !active.found &&
      collecting === undefined
    ) {
      if (selfClosing) {
        active.found = true;
        active.latex = '';
      } else {
        collecting = { owner: active, text: '', textStart: tag.end };
        stack.push({ name: tag.name, container: undefined, annotation: collecting });
      }
    } else if (!isVoid) {
      stack.push({ name: tag.name, container, annotation: undefined });
    }

    if (collecting !== undefined) {
      collecting.textStart = textStart;
    }
  }

  for (const frame of stack) {
    const container = frame.container;
    if (container !== undefined && container.found) {
      equations.push({ kind: container.kind, latex: container.latex });
    }
  }
  return equations;
}

function equationKind(tag: Tag): EquationKind | undefined {
  const classes = decodeEntities(tag.classNames).split(CLASS_SEPARATOR);
  if (tag.name === 'figure' && classes.includes('equation')) {
    return 'block';
  }
  if (tag.name === 'span' && classes.includes('notion-text-equation-token')) {
    return 'inline';
  }
  return undefined;
}

function lastOpenIndex(stack: readonly EquationElement[], name: string): number {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    if (stack[index]?.name === name) {
      return index;
    }
  }
  return -1;
}

function withoutSignature(address: string): string {
  if (!HTTP_OR_HTTPS.test(address) || !URL.canParse(address)) {
    return address;
  }
  const { host, pathname } = new URL(address);
  return isNotionFile(host, pathname) ? `https://${host}${pathname}` : address;
}

export function findFormatting(html: string): FormattingCounts {
  const counts: Record<FormattingMark, number> = {
    bold: 0,
    italic: 0,
    strikethrough: 0,
    underline: 0,
    code: 0,
  };
  const colors = new Map<string, number>();
  let preDepth = 0;
  let linkEnd = -1;
  let linkCloseMissing = false;

  for (const { tag, start } of markup(html)) {
    if (linkEnd !== -1) {
      if (start <= linkEnd) {
        continue;
      }
      linkEnd = -1;
    }
    if (tag === undefined) {
      continue;
    }
    if (tag.name === 'pre') {
      if (tag.isStartTag) {
        if (html.charAt(tag.end - 2) !== '/') {
          preDepth += 1;
        }
      } else if (preDepth > 0) {
        preDepth -= 1;
      }
      continue;
    }
    if (preDepth > 0) {
      continue;
    }
    if (tag.name === 'link') {
      if (tag.isStartTag && !linkCloseMissing) {
        const close = startOfMatch(LINK_END, html, tag.end);
        if (close === -1) {
          linkCloseMissing = true;
        } else {
          linkEnd = close;
        }
      }
      continue;
    }
    if (!tag.isStartTag) {
      continue;
    }

    const mark = FORMATTING_MARKS.get(tag.name);
    if (mark !== undefined) {
      counts[mark] += 1;
    } else if (tag.name === 'mark') {
      const color = markColor(tag.classNames);
      if (color !== undefined) {
        colors.set(color, (colors.get(color) ?? 0) + 1);
      }
    } else if (tag.name === 'span' && tag.dataColor !== undefined) {
      const color = decodeEntities(tag.dataColor);
      if (!DEFAULT_COLORS.has(color)) {
        colors.set(color, (colors.get(color) ?? 0) + 1);
      }
    }
  }

  const sortedColors = [...colors.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ...counts, colors: sortedColors };
}

function markColor(classNames: string): string | undefined {
  for (const token of decodeEntities(classNames).split(CLASS_SEPARATOR)) {
    if (token.startsWith(HIGHLIGHT_PREFIX)) {
      const color = token.slice(HIGHLIGHT_PREFIX.length);
      return DEFAULT_COLORS.has(color) ? undefined : color;
    }
  }
  return undefined;
}

export function findBlockTypes(html: string): NotionBlockType[] {
  const types: NotionBlockType[] = [];
  for (const { classNames } of startTags(html)) {
    const type = blockType(classNames.split(CLASS_SEPARATOR));
    if (type !== undefined) {
      types.push(type);
    }
  }
  return types;
}

function blockType(classes: readonly string[]): NotionBlockType | undefined {
  for (const className of classes) {
    const type = BLOCK_CLASSES.get(className);
    if (type !== undefined) {
      return type;
    }
  }
  return undefined;
}

export function findFidelityBlockTypes(html: string): NotionBlockType[] {
  return scanFidelityBlocks(html).types.map(finalBlockType);
}

export function findFidelityBlocks(html: string): CountedBlock[] {
  return scanFidelityBlocks(html).blocks.map((block) => ({
    ...block,
    type: finalBlockType(block.type),
  }));
}

function scanFidelityBlocks(html: string): FidelityScan {
  const blocks: FoundBlock[] = [];
  const types: FoundBlockType[] = [];
  const stack: OpenElement[] = [];
  const openIndexes = new Map<string, number[]>();
  const openFigures: PendingFigure[] = [];
  let pageBodies = 0;
  let skipped = 0;
  let inlineContainers = 0;
  let countedBlocks = 0;

  const close = (name: string): void => {
    const index = openIndexes.get(name)?.at(-1);
    if (index === undefined) {
      return;
    }
    while (stack.length > index) {
      const entry = stack.pop();
      if (entry === undefined) {
        break;
      }
      const sameNameIndexes = openIndexes.get(entry.name);
      sameNameIndexes?.pop();
      if (sameNameIndexes?.length === 0) {
        openIndexes.delete(entry.name);
      }
      if (entry.pageBody) {
        pageBodies -= 1;
      }
      if (entry.skip) {
        skipped -= 1;
      }
      if (entry.inlineContainer) {
        inlineContainers -= 1;
      }
      if (entry.countedBlock) {
        countedBlocks -= 1;
      }
      if (entry.figure !== undefined) {
        openFigures.pop();
        types.push(entry.figure);
      }
    }
  };

  for (const { tag } of markup(html)) {
    if (tag === undefined) {
      continue;
    }
    if (!tag.isStartTag) {
      close(tag.name);
      continue;
    }

    const classes = tag.classNames === '' ? [] : tag.classNames.split(CLASS_SEPARATOR);
    const isSkippedNow = skipped > 0;
    const inPageBody = pageBodies > 0;
    const startsSkipped =
      FIDELITY_SKIPPED_ELEMENTS.has(tag.name) ||
      classes.some((className) => STRUCTURE_TABLE_CLASSES.has(className));
    const ignoredElement = FIDELITY_IGNORED_ELEMENTS.has(tag.name);
    const isVoid = FIDELITY_VOID_ELEMENTS.has(tag.name) || html.charAt(tag.end - 2) === '/';

    let pendingFigure: PendingFigure | undefined;
    let countedBlock = false;
    if (
      inPageBody &&
      !isSkippedNow &&
      !startsSkipped &&
      !ignoredElement &&
      tag.name !== 'article' &&
      FIDELITY_UUID.test(decodeEntities(tag.id))
    ) {
      if (isFidelityWrapper(tag.name, classes)) {
        // wrappers do not count themselves; their nested blocks are still scanned
      } else if (
        inlineContainers > 0 ||
        FIDELITY_INLINE_ELEMENTS.has(tag.name) ||
        FIDELITY_SVG_MATH_ELEMENTS.has(tag.name)
      ) {
        // inline tags and svg/MathML descendants do not count themselves
      } else {
        countedBlock = true;
        const type = fidelityBlockType(tag.name, classes);
        if (type === undefined && tag.name === 'figure') {
          pendingFigure = {
            bookmark: false,
            media: classes.includes(SOURCE_CLASS),
            blockDepth: countedBlocks + 1,
          };
        }
        const foundType = type ?? pendingFigure ?? 'unsupported';
        if (pendingFigure === undefined || isVoid) {
          types.push(foundType);
        }
        blocks.push({
          type: foundType,
          id: blockId(tag),
          element: tag.name,
          classes: classes.filter((className) => className !== ''),
        });
      }
    }

    if (!isSkippedNow && !startsSkipped && !ignoredElement && !countedBlock) {
      const isBookmark = classes.includes('bookmark');
      const isMedia = classes.includes(SOURCE_CLASS) || tag.name === 'figcaption';
      const owner = openFigures.at(-1);
      if ((isBookmark || isMedia) && owner !== undefined && owner.blockDepth === countedBlocks) {
        if (isBookmark) {
          owner.bookmark = true;
        }
        if (isMedia) {
          owner.media = true;
        }
      }
    }

    if (!isVoid && !ignoredElement) {
      const entry: OpenElement = {
        name: tag.name,
        pageBody: classes.includes(PAGE_BODY_CLASS),
        skip: startsSkipped,
        inlineContainer: FIDELITY_SVG_MATH_ELEMENTS.has(tag.name),
        figure: pendingFigure,
        countedBlock,
      };
      stack.push(entry);
      let indexes = openIndexes.get(entry.name);
      if (indexes === undefined) {
        indexes = [];
        openIndexes.set(entry.name, indexes);
      }
      indexes.push(stack.length - 1);
      if (entry.pageBody) {
        pageBodies += 1;
      }
      if (entry.skip) {
        skipped += 1;
      }
      if (entry.inlineContainer) {
        inlineContainers += 1;
      }
      if (entry.countedBlock) {
        countedBlocks += 1;
      }
      if (entry.figure !== undefined) {
        openFigures.push(entry.figure);
      }
    }
  }

  for (const figure of openFigures) {
    types.push(figure);
  }
  return { blocks, types };
}

function finalBlockType(type: FoundBlockType): NotionBlockType {
  return typeof type === 'string' ? type : figureBlockType(type);
}

function fidelityBlockType(name: string, classes: readonly string[]): NotionBlockType | undefined {
  if (classes.includes('unsupported')) {
    return 'unsupported';
  }
  for (const className of classes) {
    const type = FIDELITY_BLOCK_CLASSES.get(className);
    if (type !== undefined) {
      return type;
    }
  }
  return FIDELITY_TAG_BLOCKS.get(name);
}

function figureBlockType({ bookmark, media }: PendingFigure): NotionBlockType {
  if (bookmark) {
    return 'bookmark';
  }
  if (media) {
    return 'file';
  }
  return 'unsupported';
}

function isFidelityWrapper(name: string, classes: readonly string[]): boolean {
  if (name === 'details') {
    return !classes.includes('toggle');
  }
  if (FIDELITY_WRAPPER_ELEMENTS.has(name)) {
    return true;
  }
  if (name === 'div' && classes.some((className) => FIDELITY_WRAPPER_DIV_CLASSES.has(className))) {
    return true;
  }
  return classes.includes(PAGE_BODY_CLASS);
}

export function findPageLinks(html: string): string[] {
  const ids: string[] = [];
  const figureIds: (string | undefined)[] = [];
  let openTables = 0;

  for (const { tag } of markup(html)) {
    if (tag?.name === 'table') {
      if (!tag.isStartTag) {
        openTables = Math.max(openTables - 1, 0);
      } else if (openTables > 0 || isStructureTable(tag)) {
        openTables += 1;
      }
    } else if (tag?.name === 'figure') {
      if (tag.isStartTag) {
        figureIds.push(isLinkToPage(tag) ? blockId(tag) : figureIds.at(-1));
      } else {
        figureIds.pop();
      }
    } else if (tag?.name === 'a' && tag.isStartTag && tag.href !== undefined && openTables === 0) {
      const id = linkedPageId(decodeEntities(tag.href));
      const idAround = figureIds.at(-1);
      if (id !== undefined && idAround !== '' && idAround !== id) {
        ids.push(id);
      }
    }
  }
  return ids;
}

function isStructureTable({ classNames }: Tag): boolean {
  return classNames
    .split(CLASS_SEPARATOR)
    .some((className) => STRUCTURE_TABLE_CLASSES.has(className));
}

function isLinkToPage({ classNames }: Tag): boolean {
  return classNames.split(CLASS_SEPARATOR).includes(LINK_TO_PAGE_CLASS);
}

function blockId({ id }: Tag): string {
  return decodeEntities(id).replaceAll('-', '').toLowerCase();
}

function linkedPageId(link: string): string | undefined {
  return NOT_LOCAL.test(link) ? idInAddress(link) : idInPath(withoutQuery(link));
}

function relatedPageId(link: string): string | undefined {
  if (NOT_LOCAL.test(link)) {
    return idInAddress(link);
  }
  const path = percentDecode(withoutQuery(link));
  return path.startsWith('/') ? undefined : idInPath(path);
}

function withoutQuery(link: string): string {
  return link.split(QUERY_OR_FRAGMENT, 1)[0] ?? '';
}

function idInPath(path: string): string | undefined {
  return PAGE_FILE_END.exec(path.slice(-PAGE_FILE_END_LENGTH))?.[1]?.toLowerCase();
}

function idInAddress(address: string): string | undefined {
  if (!HTTPS.test(address) || !URL.canParse(address)) {
    return undefined;
  }
  const { host, pathname } = new URL(address);
  return notionPageId(host, pathname);
}

export function percentDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function* startTags(html: string): Generator<StartTag, void, undefined> {
  for (const { tag, end } of markup(html)) {
    if (tag?.isStartTag) {
      yield { ...tag, textEnd: end === -1 ? undefined : end };
    }
  }
}

function* markup(html: string): Generator<Markup, void, undefined> {
  let start = html.indexOf('<');

  while (start !== -1) {
    let tag: Tag | undefined;
    let end: number;

    if (html.startsWith('<!--', start)) {
      const emptyComment = matchAt(EMPTY_COMMENT, html, start);
      end =
        emptyComment === ''
          ? endOfMatch(COMMENT_END, html, start + 4)
          : start + emptyComment.length;
    } else if (matchAt(TAG_START, html, start) !== '') {
      tag = readTag(html, start);
      if (tag === undefined) {
        break;
      }
      const contentEnd = tag.isStartTag ? TEXT_ONLY_ELEMENT_ENDS.get(tag.name) : undefined;
      end = contentEnd === undefined ? tag.end : startOfMatch(contentEnd, html, tag.end);
    } else if (matchAt(DECLARATION_START, html, start) !== '') {
      end = endOfMatch(DECLARATION_END, html, start + 2);
    } else {
      start = html.indexOf('<', start + 1);
      continue;
    }

    yield { tag, start, end };
    if (end === -1) {
      break;
    }
    start = html.indexOf('<', end);
  }
}

export function scanAnchors(html: string): AnchorScan {
  const hrefs: string[] = [];
  const ids = new Set<string>();
  const anchorNames = new Set<string>();

  for (const { tag } of markup(html)) {
    if (tag === undefined || !tag.isStartTag) {
      continue;
    }
    if (tag.id !== '') {
      ids.add(decodeEntities(tag.id));
    }
    if (tag.name === 'a') {
      if (tag.anchorName !== undefined) {
        anchorNames.add(decodeEntities(tag.anchorName));
      }
      if (tag.href !== undefined) {
        hrefs.push(decodeEntities(tag.href));
      }
    }
  }

  return { hrefs, ids, anchorNames };
}

export function findLinks(html: string): Links {
  const links: string[] = [];
  for (const tag of startTags(html)) {
    links.push(...tag.links);
  }

  const local: string[] = [];
  const expiring: string[] = [];
  const notionPages: NotionPageLink[] = [];
  for (const link of links.map(decodeEntities)) {
    if (!NOT_LOCAL.test(link)) {
      local.push(link);
      continue;
    }
    if (!HTTPS.test(link) || !URL.canParse(link)) {
      continue;
    }
    const { host, pathname } = new URL(link);
    const address = `https://${host}${pathname}`;
    if (isNotionFile(host, pathname)) {
      expiring.push(address);
      continue;
    }
    const id = notionPageId(host, pathname);
    if (id !== undefined) {
      notionPages.push({ id, address });
    }
  }
  return { local, expiring, notionPages };
}

function notionPageId(host: string, pathname: string): string | undefined {
  if (!NOTION_PAGE_HOSTS.has(host)) {
    return undefined;
  }
  return NOTION_PAGE_PATH_END.exec(pathname)?.[1]?.replaceAll('-', '').toLowerCase();
}

function isNotionFile(host: string, pathname: string): boolean {
  if (NOTION_FILE_HOSTS.has(host)) {
    return true;
  }
  return (
    host.endsWith(AMAZON_HOST_END) &&
    (host.startsWith(NOTION_BUCKET_HOST_START) || pathname.startsWith(NOTION_BUCKET_PATH_START))
  );
}

function readTag(html: string, start: number): Tag | undefined {
  const isStartTag = html.charAt(start + 1) !== '/';
  const nameStart = start + (isStartTag ? 1 : 2);
  const name = matchAt(TAG_NAME, html, nameStart);
  const values = new Map<string, string>();
  let classNames: string | undefined;
  let id: string | undefined;
  let dataColor: string | undefined;
  let anchorName: string | undefined;
  let position = nameStart + name.length;

  for (;;) {
    position += matchAt(ATTRIBUTE_GAP, html, position).length;
    if (position >= html.length) {
      return undefined;
    }
    if (html.charAt(position) === '>') {
      return {
        name: name.toLowerCase(),
        isStartTag,
        links: [...values.values()],
        href: values.get('href'),
        classNames: classNames ?? '',
        id: id ?? '',
        dataColor,
        anchorName,
        end: position + 1,
      };
    }

    const attribute = matchAt(ATTRIBUTE_NAME, html, position);
    position += attribute.length;
    position += matchAt(SPACES, html, position).length;

    let value = '';
    if (html.charAt(position) === '=') {
      position += 1;
      position += matchAt(SPACES, html, position).length;
      const quote = html.charAt(position);
      if (quote === '"' || quote === "'") {
        const valueEnd = html.indexOf(quote, position + 1);
        if (valueEnd === -1) {
          return undefined;
        }
        value = html.slice(position + 1, valueEnd);
        position = valueEnd + 1;
      } else {
        value = matchAt(UNQUOTED_VALUE, html, position);
        position += value.length;
      }
    }

    const key = attribute.toLowerCase();
    if ((key === 'href' || key === 'src') && !values.has(key)) {
      values.set(key, value);
    } else if (key === 'class') {
      classNames ??= value;
    } else if (key === 'id') {
      id ??= value;
    } else if (key === 'data-color') {
      dataColor ??= value;
    } else if (key === 'name') {
      anchorName ??= value;
    }
  }
}

function decodeEntities(text: string): string {
  return text.replace(
    ENTITY,
    (entity: string, decimal?: string, hexadecimal?: string, name?: string) => {
      if (name !== undefined) {
        return NAMED_ENTITIES.get(name) ?? entity;
      }
      return decimal === undefined
        ? fromCodePoint(Number.parseInt(hexadecimal ?? '', 16))
        : fromCodePoint(Number.parseInt(decimal, 10));
    },
  );
}

function fromCodePoint(codePoint: number): string {
  const isSurrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
  if (codePoint === 0 || isSurrogate || codePoint > MAX_CODE_POINT) {
    return REPLACEMENT_CHARACTER;
  }
  return String.fromCodePoint(codePoint);
}

function matchAt(stickyPattern: RegExp, text: string, index: number): string {
  stickyPattern.lastIndex = index;
  return stickyPattern.exec(text)?.[0] ?? '';
}

function startOfMatch(globalPattern: RegExp, text: string, from: number): number {
  globalPattern.lastIndex = from;
  return globalPattern.exec(text)?.index ?? -1;
}

function endOfMatch(globalPattern: RegExp, text: string, from: number): number {
  globalPattern.lastIndex = from;
  return globalPattern.test(text) ? globalPattern.lastIndex : -1;
}
