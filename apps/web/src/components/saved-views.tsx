import { useEffect, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { changeViews } from '../column-edit.js';
import type { ColumnChange } from '../column-edit.js';
import type {
  DatabaseClient,
  DatabasePropertyDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
} from '../database-client.js';
import { isViewNotFound, putView, updateStoredView } from '../saved-view-edit.js';
import { controlsToViewConfig } from '../saved-view-model.js';
import type { ViewControls } from '../saved-view-model.js';
import { storedViewRefusal } from '../view-lines.js';
import { SavedViewEditButtons } from './saved-view-edit-buttons.js';

export type SavedViewsClient = Pick<
  DatabaseClient,
  'listViews' | 'createView' | 'updateView' | 'duplicateView' | 'deleteView'
>;

export interface SavedViewsProps {
  readonly client: SavedViewsClient;
  readonly dataSourceId: string;
  readonly controls: ViewControls;
  readonly controlsError?: string | null;
  /** The active lines. They are stored instead of the controls. */
  readonly lines: DatabaseViewConfigDto | null;
  readonly columns: readonly DatabasePropertyDto[];
  readonly visible: boolean;
  /** The last change of a column. A new one puts the new name into the views and loads them again. */
  readonly columnChange: ColumnChange | null;
  /** Set while a column is changed, because a request with the old name would fail. */
  readonly locked: boolean;
  readonly onRunningChange: (running: boolean) => void;
  readonly onApply: (view: DatabaseViewDto) => Promise<void>;
  /** Called after a view got a new name, or with `null` after it was deleted. */
  readonly onViewChange: (viewId: string, view: DatabaseViewDto | null) => void;
}

export function SavedViews({
  client,
  dataSourceId,
  controls,
  controlsError = null,
  lines,
  columns,
  visible,
  columnChange,
  locked,
  onRunningChange,
  onApply,
  onViewChange,
}: SavedViewsProps): ReactElement | null {
  const [views, setViews] = useState<readonly DatabaseViewDto[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [name, setName] = useState('');
  const [running, setRunning] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pending = running || locked;
  const selected = views.find((view) => view.id === selectedId);

  useEffect(() => {
    let cancelled = false;
    setRunning(true);
    if (columnChange !== null) setViews((current) => changeViews(current, columnChange));
    const load = async (): Promise<void> => {
      try {
        const loaded = await client.listViews(dataSourceId);
        if (!cancelled) setViews(loaded);
      } catch (err) {
        if (!cancelled) setError(formatRequestError(err));
      } finally {
        if (!cancelled) setRunning(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [client, dataSourceId, columnChange]);

  useEffect(() => onRunningChange(running), [running, onRunningChange]);

  const removeView = (viewId: string): void => {
    setViews((current) => current.filter((view) => view.id !== viewId));
    setSelectedId((current) => (current === viewId ? '' : current));
    onViewChange(viewId, null);
  };

  const run = async (action: () => Promise<void>, viewId?: string): Promise<void> => {
    setError(null);
    setRunning(true);
    try {
      await action();
    } catch (err) {
      setError(formatRequestError(err));
      if (viewId !== undefined && isViewNotFound(err)) removeView(viewId);
    } finally {
      setRunning(false);
    }
  };

  const readName = (): string | null => {
    const viewName = name.trim();
    if (viewName !== '') return viewName;
    setError('View name must not be empty');
    return null;
  };

  const handleSave = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (pending) return;
    const viewName = readName();
    if (viewName === null) return;
    if (controlsError !== null) {
      setError(controlsError);
      return;
    }
    void run(async () => {
      const config = lines ?? controlsToViewConfig(controls);
      const created = await client.createView(dataSourceId, { name: viewName, config });
      setViews((current) => [...current, created]);
      setSelectedId(created.id);
      setName('');
    });
  };

  const handleApply = (): void => {
    if (pending || selected === undefined) return;
    if (selected.dataSourceId !== dataSourceId) {
      setError('This view cannot be applied: it belongs to another database');
      return;
    }
    void run(() => onApply(selected));
  };

  const handleDelete = (): void => {
    if (pending || selected === undefined) return;
    const viewId = selected.id;
    void run(async () => {
      await client.deleteView(dataSourceId, viewId);
      removeView(viewId);
    }, viewId);
  };

  const handleRename = (): void => {
    if (pending || selected === undefined) return;
    const viewId = selected.id;
    const viewName = readName();
    if (viewName === null) return;
    void run(async () => {
      const renamed = await client.updateView(dataSourceId, viewId, { name: viewName });
      setViews((current) => putView(current, renamed));
      onViewChange(viewId, renamed);
      setName('');
    }, viewId);
  };

  const handleUpdate = (): void => {
    if (pending || selected === undefined) return;
    const { id: viewId, config: known } = selected;
    if (controlsError !== null) {
      setError(controlsError);
      return;
    }
    void run(async () => {
      const result = await updateStoredView(client, dataSourceId, viewId, controls, {
        lines,
        refusal: (stored) => storedViewRefusal(stored, columns, lines === null ? undefined : known),
      });
      setViews(result.views);
      if (result.error !== null) setError(result.error);
      else setName('');
    }, viewId);
  };

  const handleDuplicate = (): void => {
    if (pending || selected === undefined) return;
    const viewId = selected.id;
    const viewName = readName();
    if (viewName === null) return;
    void run(async () => {
      const copy = await client.duplicateView(dataSourceId, viewId, viewName);
      setViews((current) => putView(current, copy));
      setSelectedId(copy.id);
      setName('');
    }, viewId);
  };

  if (!visible) return null;
  const selectionDisabled = pending || selected === undefined;
  return (
    <form aria-label="Saved views" onSubmit={handleSave}>
      <select
        aria-label="Saved view"
        value={selectedId}
        onChange={(event) => {
          setSelectedId(event.currentTarget.value);
          setError(null);
        }}
      >
        <option value="">Select a saved view</option>
        {views.map((view) => (
          <option key={view.id} value={view.id}>
            {view.name}
          </option>
        ))}
      </select>
      <button type="button" disabled={selectionDisabled} onClick={handleApply}>
        Apply view
      </button>
      <button type="button" disabled={selectionDisabled} onClick={handleDelete}>
        Delete view
      </button>
      <input
        aria-label="Saved view name"
        type="text"
        value={name}
        onChange={(event) => setName(event.currentTarget.value)}
      />
      <button type="submit" disabled={pending}>
        Save view
      </button>
      <SavedViewEditButtons
        disabled={selectionDisabled}
        onRename={handleRename}
        onUpdate={handleUpdate}
        onDuplicate={handleDuplicate}
      />
      {error !== null ? (
        <div role="alert" data-testid="saved-view-error">
          {error}
        </div>
      ) : null}
    </form>
  );
}
