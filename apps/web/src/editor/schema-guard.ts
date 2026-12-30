import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { CONTENT_FIELD } from '../page-content-sync.js';
import { SCHEMA_VERSION, documentSchema } from './schema.js';

/** A map in the page next to the content. Every version that edited the page is a key in it. */
export const SCHEMA_FIELD = 'schema';

/** Why this tab must not edit a page. */
export type Incompatibility =
  | { readonly kind: 'version'; readonly version: number }
  | { readonly kind: 'content'; readonly name: string };

/** The collaboration extension adds a hash to the name of a mark that a text can have twice. */
const HASHED_MARK = /^(.*)--[a-zA-Z0-9+/=]{8}$/;

type Struct = Y.Item | Y.GC;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object';
}

/** Yjs types attributes as text, but another client can store any value, also null. */
function isMissing(value: unknown): boolean {
  return value === null || value === undefined;
}

function isIn(item: Y.Item, root: Y.XmlFragment): boolean {
  let { parent } = item;
  while (parent instanceof Y.AbstractType && parent._item !== null) parent = parent._item.parent;
  return Object.is(parent, root);
}

function unknownKey(
  value: unknown,
  known: Readonly<Record<string, unknown>> | null | undefined,
): string | undefined {
  if (!isRecord(value)) return undefined;
  return Object.keys(value).find((key) => value[key] !== null && !Object.hasOwn(known ?? {}, key));
}

/** The name of the mark that the collaboration extension stores under this key. */
export function markNameOf(key: string): string {
  return HASHED_MARK.exec(key)?.[1] ?? key;
}

/** Returns the name of what the schema does not know, or null. */
function unknownMark(schema: Schema, key: string, value: unknown): string | null {
  // The end of a format has no value. Its start tells everything.
  if (value === null) return null;
  const name = markNameOf(key);
  const mark = schema.marks[name];
  if (mark === undefined) return name;
  const attribute = unknownKey(value, mark.spec.attrs);
  return attribute === undefined ? null : `${name}.${attribute}`;
}

function unknownContent(item: Y.Item, schema: Schema, root: Y.XmlFragment): string | null {
  const { content, parent, parentSub } = item;
  if (parentSub !== null) {
    if (!(parent instanceof Y.XmlElement)) return null;
    const { nodeName } = parent;
    const node = schema.nodes[nodeName];
    if (node === undefined || isMissing(parent.getAttribute(parentSub))) return null;
    return Object.hasOwn(node.spec.attrs ?? {}, parentSub) ? null : `${nodeName}.${parentSub}`;
  }
  if (content instanceof Y.ContentFormat) return unknownMark(schema, content.key, content.value);
  if (content instanceof Y.ContentEmbed) return 'embed';
  if (!(content instanceof Y.ContentType)) return null;
  const { type } = content;
  if (type instanceof Y.XmlElement) {
    return schema.nodes[type.nodeName] === undefined ? type.nodeName : null;
  }
  return type instanceof Y.XmlText && parent !== root ? null : 'text outside of a block';
}

/** Everything in the document, or only what a transaction added, from the newest to the oldest. */
function* structsSince(
  doc: Y.Doc,
  before: ReadonlyMap<number, number>,
): Generator<Struct, void, undefined> {
  for (const [client, structs] of doc.store.clients) {
    const known = before.get(client) ?? 0;
    for (let index = structs.length - 1; index >= 0; index -= 1) {
      const struct = structs[index];
      if (struct === undefined || struct.id.clock + struct.length <= known) break;
      yield struct;
    }
  }
}

function findIncompatibility(
  doc: Y.Doc,
  schema: Schema,
  before: ReadonlyMap<number, number>,
): Incompatibility | null {
  const root = doc.getXmlFragment(CONTENT_FIELD);
  const versions = doc.getMap(SCHEMA_FIELD);
  for (const struct of structsSince(doc, before)) {
    if (!(struct instanceof Y.Item) || struct.deleted) continue;
    if (struct.parentSub !== null && Object.is(struct.parent, versions)) {
      const version = Number(struct.parentSub);
      // A key that is not a number was not written by any version that this one knows.
      if (!(version <= SCHEMA_VERSION)) return { kind: 'version', version };
      continue;
    }
    if (!isIn(struct, root)) continue;
    const name = unknownContent(struct, schema, root);
    if (name !== null) return { kind: 'content', name };
  }
  return null;
}

/** Why this version must not edit the document, or null if it knows everything in it. */
export function inspectDocument(doc: Y.Doc, schema = documentSchema()): Incompatibility | null {
  return findIncompatibility(doc, schema, new Map());
}

/**
 * Stores that this version edited the page. Call it before the edit reaches the document: Yjs
 * applies the changes of a client in their order, so nobody gets the edit without the version.
 */
export function storeSchemaVersion(doc: Y.Doc, version = SCHEMA_VERSION): void {
  const versions = doc.getMap(SCHEMA_FIELD);
  const key = String(version);
  // One key for each version: with a single value, the older of two tabs could win.
  if (!versions.has(key)) versions.set(key, true);
}

/**
 * Watches a document and reports the first content that this version does not know.
 *
 * It reports before the observers of the document run. The editor is one of them, and would delete
 * that content. So `onIncompatible` must detach the editor before it returns.
 */
export class SchemaGuard {
  private found: Incompatibility | null = null;

  constructor(
    private readonly doc: Y.Doc,
    private readonly onIncompatible: (reason: Incompatibility) => void,
  ) {
    // Declared before the stored updates are applied, like the content.
    doc.getXmlFragment(CONTENT_FIELD);
    doc.getMap(SCHEMA_FIELD);
    doc.on('beforeObserverCalls', this.check);
  }

  get incompatibility(): Incompatibility | null {
    return this.found;
  }

  stop(): void {
    this.doc.off('beforeObserverCalls', this.check);
  }

  private readonly check = (transaction: Y.Transaction): void => {
    if (this.found !== null) return;
    const reason = findIncompatibility(this.doc, documentSchema(), transaction.beforeState);
    if (reason === null) return;
    this.found = reason;
    this.onIncompatible(reason);
  };
}
