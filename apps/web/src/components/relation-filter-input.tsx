import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import type { DatabaseClient, DatabaseItemDto, DatabaseRowDto } from '../database-client.js';

export interface RelationFilterInputProps {
  readonly client: Pick<DatabaseClient, 'listRowsPage'>;
  readonly targetDataSourceId: string;
  readonly databases: readonly DatabaseItemDto[];
  readonly value: string;
  readonly label: string;
  readonly id?: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}

type RowsState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly rows: readonly DatabaseRowDto[] }
  | { readonly status: 'error'; readonly message: string };

/** Picks a linked row for a relation `contains` filter. */
export function RelationFilterInput({
  client,
  targetDataSourceId,
  databases,
  value,
  label,
  id,
  disabled,
  onChange,
}: RelationFilterInputProps): ReactElement {
  const [state, setState] = useState<RowsState>({ status: 'loading' });
  const seqRef = useRef(0);
  const target = databases.find((database) => database.dataSourceId === targetDataSourceId);
  const titleProp = target?.properties.find((property) => property.type === 'title')?.name;
  useEffect(() => {
    seqRef.current += 1;
    const seq = seqRef.current;
    let active = true;
    setState({ status: 'loading' });
    client.listRowsPage(targetDataSourceId, undefined, { limit: 200, offset: 0 }).then(
      (page) => {
        if (!active || seq !== seqRef.current) return;
        setState({ status: 'ready', rows: page.rows });
      },
      (error: unknown) => {
        if (!active || seq !== seqRef.current) return;
        setState({ status: 'error', message: formatRequestError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [client, targetDataSourceId]);

  const rows = state.status === 'ready' ? state.rows : [];
  const labelOf = (row: DatabaseRowDto): string => {
    const raw = titleProp === undefined ? undefined : row.values[titleProp];
    const title = typeof raw === 'string' ? raw.trim() : '';
    return title === '' ? row.id : title;
  };
  const hasValue = value !== '' && !rows.some((row) => row.id === value);
  return (
    <>
      <select
        aria-label={label}
        id={id}
        disabled={disabled || state.status !== 'ready'}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      >
        <option value="">Select a row</option>
        {hasValue ? <option value={value}>{`Selected row ${value}`}</option> : null}
        {rows.map((row) => (
          <option key={row.id} value={row.id}>
            {labelOf(row)}
          </option>
        ))}
      </select>
      {state.status === 'loading' ? (
        <span role="status" className="nn-muted">
          Loading rows...
        </span>
      ) : null}
      {state.status === 'error' ? (
        <span role="alert" data-testid="relation-filter-error">
          {state.message}
        </span>
      ) : null}
    </>
  );
}
