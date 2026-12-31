import type { FormEvent, ReactElement } from 'react';
import type { ViewTabsController } from '../use-view-tabs.js';
import { isViewLayoutType } from '../view-tabs-model.js';
import { Modal } from './modal.js';
import { errorAlert } from './view-tabs.js';

const submit = (run: () => void) => (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  run();
};

function NameField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="nn-field">
      <label htmlFor={id}>Name</label>
      <input
        id={id}
        aria-label={label}
        data-autofocus
        type="text"
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
    </div>
  );
}

function Actions({
  tabs,
  label,
  testId,
  disabled = false,
}: {
  tabs: ViewTabsController;
  label: string;
  testId?: string | undefined;
  disabled?: boolean;
}) {
  return (
    <div className="nn-dialog-actions">
      <button
        type="button"
        className="nn-button"
        disabled={tabs.viewsRunning}
        onClick={tabs.closeDialog}
      >
        Cancel
      </button>
      <button
        type="submit"
        className="nn-button nn-button-primary"
        data-testid={testId}
        disabled={tabs.viewsRunning || disabled}
      >
        {label}
      </button>
    </div>
  );
}

function NameDialog({
  tabs,
  kind,
  onSubmit,
}: {
  tabs: ViewTabsController;
  kind: 'rename' | 'duplicate';
  onSubmit: () => void;
}) {
  const title = `${kind === 'rename' ? 'Rename' : 'Duplicate'} view`;
  const open = tabs.dialog?.kind === kind;
  return (
    <Modal isOpen={open} label={title} onClose={tabs.closeDialog}>
      {open ? (
        <form className="nn-dialog-form" aria-label={`${title} form`} onSubmit={submit(onSubmit)}>
          <h2>{title}</h2>
          <NameField
            id={`nn-${kind}-view-name`}
            label={`${title} name`}
            value={tabs.nameDraft}
            onChange={tabs.setNameDraft}
          />
          {errorAlert(tabs.error)}
          <Actions tabs={tabs} label={title} />
        </form>
      ) : null}
    </Modal>
  );
}

export function ViewTabDialogs({ tabs }: { tabs: ViewTabsController }) {
  const activeDialog = tabs.dialog;
  const kind = activeDialog?.kind ?? null;
  const deleteTarget =
    activeDialog?.kind === 'delete'
      ? tabs.views.find((view) => view.id === activeDialog.viewId)
      : undefined;

  return (
    <>
      <Modal isOpen={kind === 'add'} label="Add view" onClose={tabs.closeDialog}>
        {kind === 'add' ? (
          <form
            className="nn-dialog-form"
            aria-label="Add view form"
            onSubmit={submit(tabs.submitAdd)}
          >
            <h2>Add view</h2>
            <NameField
              id="nn-new-view-name"
              label="New view name"
              value={tabs.addDraft.name}
              onChange={tabs.setAddName}
            />
            <div className="nn-field">
              <label htmlFor="nn-new-view-layout">Layout</label>
              <select
                id="nn-new-view-layout"
                aria-label="New view layout"
                value={tabs.addDraft.layoutType}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  if (isViewLayoutType(v)) tabs.setAddLayout(v);
                }}
              >
                <option value="table">Table</option>
                <option value="board">Board</option>
                <option value="list">List</option>
              </select>
            </div>
            {tabs.addDraft.layoutType === 'board' ? (
              <div className="nn-field">
                <label htmlFor="nn-new-view-group">Group column</label>
                <select
                  id="nn-new-view-group"
                  aria-label="New view group column"
                  value={tabs.addDraft.groupBy}
                  onChange={(event) => tabs.setAddGroup(event.currentTarget.value)}
                >
                  {tabs.groupableColumns.map((column) => (
                    <option key={column.name} value={column.name}>
                      {column.name}
                    </option>
                  ))}
                </select>
                {tabs.groupableColumns.length === 0 ? (
                  <p className="nn-muted">A board needs a select, status, or checkbox column.</p>
                ) : null}
              </div>
            ) : null}
            {errorAlert(tabs.error)}
            <Actions
              tabs={tabs}
              label="Create view"
              testId="create-view-submit"
              disabled={tabs.addDraft.layoutType === 'board' && tabs.groupableColumns.length === 0}
            />
          </form>
        ) : null}
      </Modal>
      <NameDialog tabs={tabs} kind="rename" onSubmit={tabs.submitRename} />
      <NameDialog tabs={tabs} kind="duplicate" onSubmit={tabs.submitDuplicate} />
      <Modal
        isOpen={kind === 'delete'}
        role="alertdialog"
        label="Delete view"
        className="nn-confirm"
        onClose={tabs.closeDialog}
      >
        {kind === 'delete' ? (
          <>
            <h2>Delete “{deleteTarget?.name ?? ''}”?</h2>
            <p>This view is removed for everyone. Rows of the database are not deleted.</p>
            {errorAlert(tabs.error)}
            <div className="nn-dialog-actions">
              <button
                type="button"
                className="nn-button"
                data-autofocus
                disabled={tabs.viewsRunning}
                onClick={tabs.closeDialog}
              >
                Cancel
              </button>
              <form aria-label="Confirm delete view" onSubmit={submit(tabs.confirmDelete)}>
                <button
                  type="submit"
                  data-testid="confirm-delete-view"
                  disabled={tabs.viewsRunning}
                >
                  Delete view
                </button>
              </form>
            </div>
          </>
        ) : null}
      </Modal>
    </>
  );
}
