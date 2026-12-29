import type { ReactElement } from 'react';
import { describeView } from '../active-view.js';
import type { DatabaseViewDto } from '../database-client.js';

export interface ActiveViewStatusProps {
  readonly view: DatabaseViewDto;
  readonly onClear: () => void;
}

export function ActiveViewStatus({ view, onClear }: ActiveViewStatusProps): ReactElement {
  return (
    <div>
      <span role="status" data-testid="active-view-status">
        {describeView(view)}
      </span>
      <button type="button" onClick={onClear}>
        Clear view
      </button>
    </div>
  );
}
