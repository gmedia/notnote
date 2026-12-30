import type { ReactElement } from 'react';
import type { DatabaseNav } from '../use-database-nav.js';
import { Icon } from './icons.js';

export interface DatabaseListProps {
  readonly nav: DatabaseNav;
  /** `null` unless a database is what the main area shows. */
  readonly openId: string | null;
  readonly onOpen: (dataSourceId: string) => void;
  readonly onCreate: () => void;
}

export function DatabaseList({ nav, openId, onOpen, onCreate }: DatabaseListProps): ReactElement {
  return (
    <section aria-label="Database list" className="nn-sidebar-section">
      <h2>Databases</h2>
      {nav.status === 'loading' ? (
        <p className="nn-muted nn-sidebar-note" role="status">
          Loading databases...
        </p>
      ) : null}
      {nav.status === 'error' ? (
        <p className="nn-danger nn-sidebar-note">Databases could not be loaded</p>
      ) : null}
      {nav.choices.length > 0 ? (
        <ul>
          {nav.choices.map((choice) => (
            <li key={choice.dataSourceId}>
              <button
                type="button"
                className="nn-nav-row"
                data-data-source-id={choice.dataSourceId}
                aria-current={choice.dataSourceId === openId ? 'page' : undefined}
                onClick={() => onOpen(choice.dataSourceId)}
              >
                <Icon name="database" />
                <span className="nn-page-label">{choice.title}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="nn-nav-row nn-nav-new" onClick={onCreate}>
        <Icon name="plus" />
        New database
      </button>
    </section>
  );
}
