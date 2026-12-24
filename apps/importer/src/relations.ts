import { byTitleThenId, readProperties, type DatabaseIdentity } from './databases.js';
import { RELATION_TYPE, type PropertyRow } from './links.js';
import { copyWithoutPage } from './pages.js';
import type { RowPage } from './row-pages.js';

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

type LinksByPage = Map<string, number>;
type RelationLinks = Pick<ExportedRelation, 'targets' | 'unknownDatabase' | 'notInExport'>;

export function listRelations(path: string): ExportRelations {
  const linksByProperty = new Map<string, LinksByPage>();
  const { databases, pages, rowPages } = readProperties(path, (databaseId, rows) => {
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

  const findTargets = (links: LinksByPage): RelationLinks => {
    const linksByDatabase = new Map<string, number>();
    let unknownDatabase = 0;
    let notInExport = 0;
    for (const [pageId, count] of links) {
      const databaseId = databaseByPage.get(pageId);
      if (!pageIds.has(pageId)) {
        notInExport += count;
      } else if (databaseId === undefined) {
        unknownDatabase += count;
      } else {
        linksByDatabase.set(databaseId, (linksByDatabase.get(databaseId) ?? 0) + count);
      }
    }
    const targets = [...linksByDatabase]
      .map(([id, count]) => ({ title: titles.get(id) ?? '', id, links: count }))
      .sort(byTitleThenId);
    return { targets, unknownDatabase, notInExport };
  };

  const relations = databases.flatMap(({ title, id, properties }) =>
    properties
      .filter(({ type }) => type === RELATION_TYPE)
      .map(({ name }) => ({
        title,
        id,
        property: name,
        ...findTargets(linksByProperty.get(propertyKey(id, name.trim())) ?? new Map()),
      })),
  );
  return { databases: databases.length, rowPages: rowPages.length, relations };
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
