import { readProperties, type DatabaseProperties, type DatabaseProperty } from './databases.js';

export interface PropertyChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly name: string;
  readonly inferredType: string | null;
  readonly previousInferredType: string | null;
}

export interface DatabaseLayoutChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly previousTitle: string | null;
  readonly id: string;
  readonly properties: readonly PropertyChange[];
  readonly reordered: boolean;
}

export interface LayoutComparison {
  readonly databases: readonly DatabaseLayoutChange[];
  readonly unchanged: number;
}

export function compareLayouts(oldPath: string, newPath: string): LayoutComparison {
  const oldDatabases = byId(readProperties(oldPath, () => undefined).databases);
  const newDatabases = byId(readProperties(newPath, () => undefined).databases);
  const added: DatabaseLayoutChange[] = [];
  const removed: DatabaseLayoutChange[] = [];
  const changed: DatabaseLayoutChange[] = [];
  let unchanged = 0;

  for (const [id, newDatabase] of newDatabases) {
    const oldDatabase = oldDatabases.get(id);
    if (oldDatabase === undefined) {
      added.push(databaseChange('added', newDatabase.title, null, id));
    } else {
      const comparison = compareDatabase(oldDatabase, newDatabase);
      if (comparison === undefined) {
        unchanged += 1;
      } else {
        changed.push(comparison);
      }
    }
  }
  for (const [id, oldDatabase] of oldDatabases) {
    if (!newDatabases.has(id)) {
      removed.push(databaseChange('removed', oldDatabase.title, null, id));
    }
  }
  return {
    databases: [...added.sort(byIdOnly), ...removed.sort(byIdOnly), ...changed.sort(byIdOnly)],
    unchanged,
  };
}

function byId(databases: readonly DatabaseProperties[]): Map<string, DatabaseProperties> {
  return new Map(databases.map((database) => [database.id, database]));
}

function byIdOnly(a: DatabaseLayoutChange, b: DatabaseLayoutChange): number {
  return a.id < b.id ? -1 : 1;
}

function databaseChange(
  change: 'added' | 'removed',
  title: string,
  previousTitle: string | null,
  id: string,
): DatabaseLayoutChange {
  return { change, title, previousTitle, id, properties: [], reordered: false };
}

function compareDatabase(
  oldDatabase: DatabaseProperties,
  newDatabase: DatabaseProperties,
): DatabaseLayoutChange | undefined {
  const oldProperties = oldDatabase.properties;
  const newProperties = newDatabase.properties;
  const titleChanged = oldDatabase.title !== newDatabase.title;
  if (!titleChanged && sameProperties(oldProperties, newProperties)) {
    return undefined;
  }

  const oldByName = byName(oldProperties);
  const newByName = byName(newProperties);
  const added = newProperties
    .filter(({ name }) => !oldByName.has(name))
    .map((property): PropertyChange => ({
      change: 'added',
      name: property.name,
      inferredType: inferredType(property),
      previousInferredType: null,
    }));
  const removed = oldProperties
    .filter(({ name }) => !newByName.has(name))
    .map((property): PropertyChange => ({
      change: 'removed',
      name: property.name,
      inferredType: null,
      previousInferredType: inferredType(property),
    }));
  const changed = newProperties.flatMap((property): PropertyChange[] => {
    const oldProperty = oldByName.get(property.name);
    if (oldProperty === undefined || inferredType(oldProperty) === inferredType(property)) {
      return [];
    }
    return [
      {
        change: 'changed',
        name: property.name,
        inferredType: inferredType(property),
        previousInferredType: inferredType(oldProperty),
      },
    ];
  });
  const oldCommon = oldProperties.filter(({ name }) => newByName.has(name)).map(({ name }) => name);
  const newCommon = newProperties.filter(({ name }) => oldByName.has(name)).map(({ name }) => name);
  const reordered = oldCommon.some((name, index) => name !== newCommon[index]);

  return {
    change: 'changed',
    title: newDatabase.title,
    previousTitle: titleChanged ? oldDatabase.title : null,
    id: newDatabase.id,
    properties: [...added, ...removed, ...changed],
    reordered,
  };
}

function byName(properties: readonly DatabaseProperty[]): Map<string, DatabaseProperty> {
  return new Map(properties.map((property) => [property.name, property]));
}

function sameProperties(
  oldProperties: readonly DatabaseProperty[],
  newProperties: readonly DatabaseProperty[],
): boolean {
  return (
    oldProperties.length === newProperties.length &&
    oldProperties.every(
      (property, index) =>
        property.name === newProperties[index]?.name &&
        inferredType(property) === inferredType(newProperties[index]),
    )
  );
}

function inferredType(property: DatabaseProperty | undefined): string | null {
  return property?.type ?? null;
}
