import { byTitleThenId, findProperties, type DatabaseIdentity } from './databases.js';
import { openHtmlExport } from './inspect.js';
import { RELATION_TYPE, type PropertyRow } from './links.js';
import { copyWithoutPage } from './pages.js';
import type { RowPage } from './row-pages.js';
import type { ExportFile } from './zip.js';

export interface RelationTarget extends DatabaseIdentity {
  readonly links: number;
}

export interface ExportedRelation extends DatabaseIdentity {
  readonly property: string;
  readonly targets: readonly RelationTarget[];
  readonly unknownDatabase: number;
  readonly notInExport: number;
}

export interface ExportRelations {
  readonly databases: number;
  readonly rowPages: number;
  readonly relations: readonly ExportedRelation[];
}

export interface MissingRelationTarget {
  readonly id: string;
  readonly links: number;
}

export interface MissingRelation extends DatabaseIdentity {
  readonly property: string;
  readonly targets: readonly MissingRelationTarget[];
}

export interface ExportMissingRelations extends ExportRelations {
  readonly missingRelations: readonly MissingRelation[];
}

export interface RelationTotals {
  readonly total: number;
  readonly resolved: number;
  readonly missing: number;
}

type LinksByPage = Map<string, number>;
type RelationLinks = Pick<ExportedRelation, 'targets' | 'unknownDatabase' | 'notInExport'>;

interface ClassifiedLinks extends RelationLinks {
  readonly missing: readonly MissingRelationTarget[];
}

export function listRelations(path: string): ExportRelations {
  return findRelations(openHtmlExport(path).counted);
}

export function listMissingRelations(path: string): ExportMissingRelations {
  return findRelationsAndMissing(openHtmlExport(path).counted);
}

export function findRelations(counted: readonly ExportFile[]): ExportRelations {
  const { databases, rowPages, relations } = findRelationsAndMissing(counted);
  return { databases, rowPages, relations };
}

function findRelationsAndMissing(counted: readonly ExportFile[]): ExportMissingRelations {
  const linksByProperty = new Map<string, LinksByPage>();
  const { databases, pages, rowPages } = findProperties(counted, (databaseId, rows) => {
    for (const [name, linkedIds] of linkedIdsByName(rows)) {
      const key = propertyKey(databaseId, name);
      const links = linksByProperty.get(key) ?? new Map<string, number>();
      addLinks(links, linkedIds);
      linksByProperty.set(key, links);
    }
  });

  const titles = new Map(databases.map(({ id, title }) => [id, title]));
  const pageIds = new Set(pages.map(({ id }) => id));
  const databaseByPage = findDatabases(rowPages);

  const findTargets = (links: LinksByPage): ClassifiedLinks => {
    const linksByDatabase = new Map<string, number>();
    const missing: MissingRelationTarget[] = [];
    let unknownDatabase = 0;
    let notInExport = 0;
    for (const [pageId, count] of links) {
      const databaseId = databaseByPage.get(pageId);
      if (!pageIds.has(pageId)) {
        notInExport += count;
        missing.push({ id: pageId, links: count });
      } else if (databaseId === undefined) {
        unknownDatabase += count;
      } else {
        linksByDatabase.set(databaseId, (linksByDatabase.get(databaseId) ?? 0) + count);
      }
    }
    const targets = [...linksByDatabase]
      .map(([id, count]) => ({ title: titles.get(id) ?? '', id, links: count }))
      .sort(byTitleThenId);
    missing.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { targets, unknownDatabase, notInExport, missing };
  };

  const relations: ExportedRelation[] = [];
  const missingRelations: MissingRelation[] = [];
  for (const { title, id, properties } of databases) {
    for (const { name, type } of properties) {
      if (type !== RELATION_TYPE) {
        continue;
      }
      const { targets, unknownDatabase, notInExport, missing } = findTargets(
        linksByProperty.get(propertyKey(id, name.trim())) ?? new Map(),
      );
      relations.push({ title, id, property: name, targets, unknownDatabase, notInExport });
      if (missing.length > 0) {
        missingRelations.push({ title, id, property: name, targets: missing });
      }
    }
  }
  return { databases: databases.length, rowPages: rowPages.length, relations, missingRelations };
}

export function countRelationLinks(relations: readonly ExportedRelation[]): RelationTotals {
  const missing = relations.reduce((total, { notInExport }) => total + notInExport, 0);
  const resolved = relations
    .flatMap(({ targets, unknownDatabase }) => [...targets, { links: unknownDatabase }])
    .reduce((total, { links }) => total + links, 0);
  return { total: resolved + missing, resolved, missing };
}

function linkedIdsByName(rows: readonly PropertyRow[]): ReadonlyMap<string, ReadonlySet<string>> {
  const idsByName = new Map<string, Set<string>>();
  for (const { name, linkedIds } of rows) {
    const ids = idsByName.get(name) ?? new Set();
    for (const id of linkedIds) {
      ids.add(id);
    }
    idsByName.set(name, ids);
  }
  return idsByName;
}

function addLinks(links: LinksByPage, linkedIds: ReadonlySet<string>): void {
  for (const id of linkedIds) {
    const count = links.get(id);
    links.set(count === undefined ? copyWithoutPage(id) : id, (count ?? 0) + 1);
  }
}

function propertyKey(databaseId: string, name: string): string {
  return copyWithoutPage(`${databaseId} ${name}`);
}

function findDatabases(rowPages: readonly RowPage[]): ReadonlyMap<string, string | undefined> {
  const databaseByPage = new Map<string, string | undefined>();
  for (const { id, databaseIds } of rowPages) {
    for (const databaseId of databaseIds) {
      const isOther = databaseByPage.has(id) && databaseByPage.get(id) !== databaseId;
      databaseByPage.set(id, isOther ? undefined : databaseId);
    }
  }
  return databaseByPage;
}
