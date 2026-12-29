import { comparableId } from './block-tree.js';
import type { NotionObject } from './client.js';
import { isRecord } from './database-schema.js';

export interface InventoryEntry {
  readonly id: string;
  /** The plain text of all title parts, exactly as in Notion. */
  readonly title: string;
  /** `null` at the top level. */
  readonly parentId: string | null;
  readonly url: string | null;
  readonly lastEditedTime: string | null;
}

/**
 * - `parent_not_shared`: the parent is not in the list, or is not of the type that the object names.
 * - `parent_missing`: Notion gives no usable parent, or the lookup does not know the block.
 * - `cycle`: the object is its own ancestor.
 * - `archived`: the object is in the trash. It keeps its place, so its children keep their parent.
 * - `title_unreadable`: the object has no readable title, so `title` is empty.
 * - `duplicate`: the ID was already listed. Only the first object is used.
 * - `invalid_object`: not a page or database with an ID. It is in no other list.
 */
export type InventoryProblemReason =
  | 'parent_not_shared'
  | 'parent_missing'
  | 'cycle'
  | 'archived'
  | 'title_unreadable'
  | 'duplicate'
  | 'invalid_object';

export interface InventoryProblem {
  /** `null` if the object has no ID. */
  readonly id: string | null;
  readonly reason: InventoryProblemReason;
  /** The ID of the parent page, database or block that could not be used, if there is one. */
  readonly parentId: string | null;
}

export interface InventoryBlockParent {
  readonly id: string;
  readonly blockId: string;
}

export interface Inventory {
  readonly pages: readonly InventoryEntry[];
  readonly databases: readonly InventoryEntry[];
  /** Pages whose parent is a database, also when that database is not shared. */
  readonly rows: readonly InventoryEntry[];
  /** The IDs of all pages, databases and rows, every parent before its children. */
  readonly order: readonly string[];
  /** Objects inside a block. They are at the top level until `resolveBlockParents` places them. */
  readonly blockParents: readonly InventoryBlockParent[];
  readonly problems: readonly InventoryProblem[];
}

/** Returns the ID of the page that contains the block, or nothing if it is not known. */
export type BlockParentLookup = (blockId: string) => string | null | undefined;

type EntryKind = 'page' | 'database' | 'row';
type LinkType = 'page_id' | 'database_id' | 'block_id';

interface ParentLink {
  readonly type: LinkType;
  readonly id: string;
}

interface FoundObject {
  readonly kind: EntryKind;
  readonly parent: ParentLink | 'workspace' | null;
  readonly entry: InventoryEntry;
}

/** Maps every ID to its parent, or to `null` at the top level. */
type ParentMap = Map<string, string | null>;

const LINK_TYPES: readonly LinkType[] = ['page_id', 'database_id', 'block_id'];

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readParent(object: NotionObject): ParentLink | 'workspace' | null {
  const parent = object['parent'];
  if (!isRecord(parent)) {
    return null;
  }
  if (parent['type'] === 'workspace') {
    return 'workspace';
  }
  const type = LINK_TYPES.find((linkType) => linkType === parent['type']);
  const id = type === undefined ? undefined : parent[type];
  return type === undefined || typeof id !== 'string' || id === '' ? null : { type, id };
}

function titleParts(object: NotionObject): unknown {
  if (object.object === 'database') {
    return object['title'];
  }
  const properties = object['properties'];
  if (!isRecord(properties)) {
    return undefined;
  }
  for (const property of Object.values(properties)) {
    if (isRecord(property) && property['type'] === 'title') {
      return property['title'];
    }
  }
  return undefined;
}

function readTitle(object: NotionObject): string | null {
  const content = titleParts(object);
  if (!Array.isArray(content)) {
    return null;
  }
  const parts: readonly unknown[] = content;
  let title = '';
  for (const part of parts) {
    const text = isRecord(part) ? part['plain_text'] : undefined;
    if (typeof text !== 'string') {
      return null;
    }
    title += text;
  }
  return title;
}

/** Moves every member of a cycle to the top level. What is below a member stays there. */
function cutCycles(parents: ParentMap): InventoryProblem[] {
  const members = new Set<string>();
  const visitedFrom = new Map<string, string>();
  for (const start of parents.keys()) {
    let current: string | null = start;
    while (current !== null && !visitedFrom.has(current)) {
      visitedFrom.set(current, start);
      current = parents.get(current) ?? null;
    }
    if (current !== null && visitedFrom.get(current) === start) {
      while (current !== null && !members.has(current)) {
        members.add(current);
        current = parents.get(current) ?? null;
      }
    }
  }

  const problems: InventoryProblem[] = [];
  for (const [id, parentId] of parents) {
    if (members.has(id)) {
      problems.push({ id, reason: 'cycle', parentId });
      parents.set(id, null);
    }
  }
  return problems;
}

/** Expects parents without cycles. Goes level by level and keeps the order of siblings. */
function orderByParent(parents: ParentMap): string[] {
  const order: string[] = [];
  const childrenOf = new Map<string, string[]>();
  for (const [id, parentId] of parents) {
    if (parentId === null) {
      order.push(id);
      continue;
    }
    const siblings = childrenOf.get(parentId);
    if (siblings === undefined) {
      childrenOf.set(parentId, [id]);
    } else {
      siblings.push(id);
    }
  }
  // The loop also reaches the children that it adds.
  for (const id of order) {
    for (const child of childrenOf.get(id) ?? []) {
      order.push(child);
    }
  }
  return order;
}

function withParents(entries: readonly InventoryEntry[], parents: ParentMap): InventoryEntry[] {
  return entries.map((entry) => ({ ...entry, parentId: parents.get(entry.id) ?? null }));
}

/**
 * Plans what an import has to create from the objects of `NotionClient.search`.
 *
 * Every object is in exactly one of `pages`, `databases` and `rows`, in input order, or has a
 * problem that says why not. An object without a usable parent and every member of a cycle go to
 * the top level. An object can have more than one problem.
 */
export function planInventory(objects: readonly NotionObject[]): Inventory {
  const problems: InventoryProblem[] = [];
  const found = new Map<string, FoundObject>();

  for (const object of objects) {
    const { id, object: type } = object;
    if (typeof id !== 'string' || id.trim() === '' || (type !== 'page' && type !== 'database')) {
      problems.push({ id: stringOrNull(id), reason: 'invalid_object', parentId: null });
      continue;
    }
    const key = comparableId(id);
    if (found.has(key)) {
      problems.push({ id, reason: 'duplicate', parentId: null });
      continue;
    }
    const title = readTitle(object);
    if (title === null) {
      problems.push({ id, reason: 'title_unreadable', parentId: null });
    }
    if (object['archived'] === true || object['in_trash'] === true) {
      problems.push({ id, reason: 'archived', parentId: null });
    }
    const parent = readParent(object);
    const isRow =
      type === 'page' && parent !== null && parent !== 'workspace' && parent.type === 'database_id';
    found.set(key, {
      kind: isRow ? 'row' : type,
      parent,
      entry: {
        id,
        title: title ?? '',
        parentId: null,
        url: stringOrNull(object['url']),
        lastEditedTime: stringOrNull(object['last_edited_time']),
      },
    });
  }

  const parents: ParentMap = new Map();
  const blockParents: InventoryBlockParent[] = [];
  const entries: Record<EntryKind, InventoryEntry[]> = { page: [], database: [], row: [] };
  for (const { kind, parent, entry } of found.values()) {
    const { id } = entry;
    entries[kind].push(entry);
    parents.set(id, null);
    if (parent === null) {
      problems.push({ id, reason: 'parent_missing', parentId: null });
    } else if (parent !== 'workspace' && parent.type === 'block_id') {
      blockParents.push({ id, blockId: parent.id });
    } else if (parent !== 'workspace') {
      const target = found.get(comparableId(parent.id));
      const needsDatabase = parent.type === 'database_id';
      if (target === undefined || (target.kind === 'database') !== needsDatabase) {
        problems.push({ id, reason: 'parent_not_shared', parentId: parent.id });
      } else {
        parents.set(id, target.entry.id);
      }
    }
  }

  const cycles = cutCycles(parents);
  return {
    pages: withParents(entries.page, parents),
    databases: withParents(entries.database, parents),
    rows: withParents(entries.row, parents),
    order: orderByParent(parents),
    blockParents,
    problems: problems.concat(cycles),
  };
}

/**
 * Places the objects of `blockParents` below the page that contains their block, and returns a new
 * plan without open block parents. An object whose page is not known or not shared stays at the
 * top level with a problem. The new parents can close a cycle, which is cut as in `planInventory`.
 */
export function resolveBlockParents(inventory: Inventory, lookup: BlockParentLookup): Inventory {
  const { pages, databases, rows } = inventory;
  const pageIds = new Map<string, string>();
  for (const list of [pages, rows]) {
    for (const { id } of list) {
      pageIds.set(comparableId(id), id);
    }
  }
  // Starts with `order`, so that siblings keep their order.
  const parents: ParentMap = new Map(inventory.order.map((id) => [id, null]));
  for (const list of [pages, databases, rows]) {
    for (const { id, parentId } of list) {
      parents.set(id, parentId);
    }
  }

  const problems = [...inventory.problems];
  for (const { id, blockId } of inventory.blockParents) {
    const owner = lookup(blockId) ?? null;
    const pageId = owner === null ? undefined : pageIds.get(comparableId(owner));
    if (owner === null) {
      problems.push({ id, reason: 'parent_missing', parentId: blockId });
    } else if (pageId === undefined) {
      problems.push({ id, reason: 'parent_not_shared', parentId: owner });
    } else {
      parents.set(id, pageId);
    }
  }

  const cycles = cutCycles(parents);
  return {
    pages: withParents(pages, parents),
    databases: withParents(databases, parents),
    rows: withParents(rows, parents),
    order: orderByParent(parents),
    blockParents: [],
    problems: problems.concat(cycles),
  };
}
