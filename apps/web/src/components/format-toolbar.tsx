import type { ReactElement } from 'react';
import { TOOLBAR_ACTIONS } from '../format-toolbar.js';
import type { ToolbarActionId } from '../format-toolbar.js';
import { Icon } from './editor/icons.js';

export interface FormatToolbarProps {
  readonly disabled: boolean;
  readonly isActionActive: (id: ToolbarActionId) => boolean;
  readonly onRunAction: (id: ToolbarActionId) => void;
}

export function FormatToolbar({
  disabled,
  isActionActive,
  onRunAction,
}: FormatToolbarProps): ReactElement {
  return (
    <div role="toolbar" aria-label="Text formatting" data-testid="format-toolbar">
      {TOOLBAR_ACTIONS.map((meta) => (
        <button
          type="button"
          key={meta.id}
          data-testid={'format-btn-' + meta.id}
          aria-label={meta.label}
          aria-pressed={isActionActive(meta.id)}
          disabled={disabled}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => {
            onRunAction(meta.id);
          }}
        >
          <Icon name={meta.id} />
          {/* The style hides this text, so that only the icon shows. */}
          {meta.label}
        </button>
      ))}
    </div>
  );
}
