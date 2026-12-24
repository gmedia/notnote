const CSV_NAME = /^(.+) ([\da-fA-F]{32})(_all)?\.[cC][sS][vV]$/s;
const DATA_SOURCE_START = /^(.+?) ([\da-fA-F]{32})_/s;

export interface DatabaseName {
  readonly title: string;
  readonly databaseId: string;
  readonly dataSourceId: string | undefined;
  readonly hasAllRows: boolean;
}

export function readDatabaseName(name: string): DatabaseName | undefined {
  const [, start, lastId, all] = CSV_NAME.exec(name) ?? [];
  if (start === undefined || lastId === undefined) {
    return undefined;
  }

  const id = lastId.toLowerCase();
  const hasAllRows = all !== undefined;
  const [, title, firstId] = DATA_SOURCE_START.exec(start) ?? [];
  if (title === undefined || firstId === undefined) {
    return { title: start, databaseId: id, dataSourceId: undefined, hasAllRows };
  }
  return { title, databaseId: firstId.toLowerCase(), dataSourceId: id, hasAllRows };
}
