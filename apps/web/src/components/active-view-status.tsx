import type { ReactElement } from 'react';
import { describeView } from '../active-view.js';
import type { DatabaseViewDto } from '../database-client.js';

export interface ActiveViewStatusProps {
  readonly view: DatabaseViewDto;
  readonly columns?: readonly { readonly name: string; readonly type: string }[] | undefined;
  readonly busy: boolean;
  readonly onClear: () => void;
}

export function ActiveViewStatus({
  view,
  columns,
  busy,
  onClear,
}: ActiveViewStatusProps): ReactElement {
  return (
    <div>
      <span role="status" data-testid="active-view-status">
        {describeView(view, columns)}
      </span>
      <button type="button" disabled={busy} onClick={onClear}>
        Clear view
      </button>
    </div>
  );
}
