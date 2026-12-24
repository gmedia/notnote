import { byTitleThenId, readProperties, type DatabaseIdentity } from './databases.js';
import { reading } from './inspect.js';
import { pageTitle } from './pages.js';

export interface ExportedRowPage {
  readonly title: string;
  readonly id: string;
  readonly databases: readonly DatabaseIdentity[];
}

export interface ExportRowPages {
  readonly databases: number;
  readonly rowPages: readonly ExportedRowPage[];
}

export function listRowPages(path: string): ExportRowPages {
  const { databases, pages, rowPages } = readProperties(path, () => undefined);
  const identitiesById = new Map<string, DatabaseIdentity>(
    databases.map(({ title, id }) => [id, { title, id }]),
  );
  const namesByFile = new Map(pages.map(({ file, name }) => [file.name, name]));
  const listed = rowPages
    .map(({ file, id, databaseIds }) => ({
      title: pageTitle(reading(file.name, file.readText), namesByFile.get(file.name) ?? ''),
      id,
      databases: [...databaseIds]
        .map((databaseId) => identitiesById.get(databaseId) ?? { title: '', id: databaseId })
        .sort(byTitleThenId),
    }))
    .sort(byRowPage);
  return { databases: databases.length, rowPages: listed };
}

function byRowPage(a: ExportedRowPage, b: ExportedRowPage): number {
  if (a.title === b.title && a.id === b.id) {
    return 0;
  }
  return byTitleThenId(a, b);
}
