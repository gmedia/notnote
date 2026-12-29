import { useEffect, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import type { DatabaseClient, DatabaseViewDto } from '../database-client.js';
import { isViewNotFound, putView, updateStoredView } from '../saved-view-edit.js';
import { controlsToViewConfig, viewConfigToControls } from '../saved-view-model.js';
import type { ViewControlOptions, ViewControls } from '../saved-view-model.js';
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
  readonly options: ViewControlOptions;
  readonly visible: boolean;
  readonly onApply: (dataSourceId: string, controls: ViewControls) => Promise<void>;
}

export function SavedViews({
  client,
  dataSourceId,
  controls,
  controlsError = null,
  options,
  visible,
  onApply,
}: SavedViewsProps): ReactElement | null {
  const [views, setViews] = useState<readonly DatabaseViewDto[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [name, setName] = useState('');
  const [pending, setPending] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const selected = views.find((view) => view.id === selectedId);

  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const loaded = await client.listViews(dataSourceId);
        if (!cancelled) setViews(loaded);
      } catch (err) {
        if (!cancelled) setError(formatRequestError(err));
      } finally {
        if (!cancelled) setPending(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [client, dataSourceId]);

  const removeView = (viewId: string): void => {
    setViews((current) => current.filter((view) => view.id !== viewId));
    setSelectedId((current) => (current === viewId ? '' : current));
  };

  const run = async (action: () => Promise<void>, viewId?: string): Promise<void> => {
    setError(null);
    setPending(true);
    try {
      await action();
    } catch (err) {
      setError(formatRequestError(err));
      if (viewId !== undefined && isViewNotFound(err)) removeView(viewId);
    } finally {
      setPending(false);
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
      const config = controlsToViewConfig(controls);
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
    const result = viewConfigToControls(selected.config, options);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    void run(() => onApply(selected.dataSourceId, result.controls));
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
      setName('');
    }, viewId);
  };

  const handleUpdate = (): void => {
    if (pending || selected === undefined) return;
    const viewId = selected.id;
    if (controlsError !== null) {
      setError(controlsError);
      return;
    }
    void run(async () => {
      const result = await updateStoredView(client, dataSourceId, viewId, controls);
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
