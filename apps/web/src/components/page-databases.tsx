import type { ReactElement } from 'react';
import { pageDisplayTitle } from '../tree-model.js';
import type { PlacedDatabase } from '../tree-model.js';
import { Icon } from './icons.js';

export interface PageDatabasesProps {
  readonly databases: readonly PlacedDatabase[];
  readonly onOpen: (dataSourceId: string) => void;
}

/** The databases inside the open page. A page without one shows nothing. */
export function PageDatabases({ databases, onOpen }: PageDatabasesProps): ReactElement | null {
  if (databases.length === 0) return null;
  return (
    <section aria-label="Databases in this page" className="nn-page-databases">
      <h2>Databases</h2>
      <ul>
        {databases.map(({ dataSourceId, title }) => (
          <li key={dataSourceId}>
            <button type="button" onClick={() => onOpen(dataSourceId)}>
              <Icon name="database" />
              <span className="nn-page-label">{pageDisplayTitle(title)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
