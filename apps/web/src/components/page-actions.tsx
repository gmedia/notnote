import { useState } from 'react';
import type { FormEvent } from 'react';
import { moveTargetPages, pageDisplayTitle } from '../tree-model.js';
import type { PageDto } from '../types.js';

interface CreatePageFormProps {
  readonly title: string;
  readonly parentId: string | null;
  readonly pages: readonly PageDto[];
  readonly disabled: boolean;
  readonly onTitleChange: (title: string) => void;
  readonly onParentChange: (parentId: string | null) => void;
  readonly onCreate: () => void;
}

export function CreatePageForm(props: CreatePageFormProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    props.onCreate();
  };

  return (
    <form aria-label="Create page" onSubmit={handleSubmit}>
      <label htmlFor="create-page-title">New page title</label>
      <input
        id="create-page-title"
        name="title"
        type="text"
        value={props.title}
        onChange={(event) => props.onTitleChange(event.currentTarget.value)}
      />
      <label htmlFor="create-page-parent">New page parent</label>
      <select
        id="create-page-parent"
        value={props.parentId ?? ''}
        onChange={(event) =>
          props.onParentChange(event.currentTarget.value === '' ? null : event.currentTarget.value)
        }
      >
        <option value="">Root (no parent)</option>
        {props.pages.map((page) => (
          <option value={page.id} key={page.id}>
            {pageDisplayTitle(page.title)}
          </option>
        ))}
      </select>
      <button type="submit" disabled={props.disabled}>
        Create page
      </button>
    </form>
  );
}

interface RenamePageFormProps {
  readonly title: string;
  readonly disabled: boolean;
  readonly onTitleChange: (title: string) => void;
  readonly onRename: () => void;
}

export function RenamePageForm(props: RenamePageFormProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    props.onRename();
  };

  return (
    <form aria-label="Rename page" onSubmit={handleSubmit}>
      <label htmlFor="rename-page-title">Rename selected page</label>
      <input
        id="rename-page-title"
        name="renameTitle"
        type="text"
        value={props.title}
        onChange={(event) => props.onTitleChange(event.currentTarget.value)}
      />
      <button type="submit" disabled={props.disabled}>
        Rename
      </button>
    </form>
  );
}

interface MoveFormProps {
  readonly pages: readonly PageDto[];
  readonly movingPageId: string;
  readonly disabled: boolean;
  readonly onMove: (parentId: string | null) => void;
}

export function MoveForm(props: MoveFormProps) {
  const [target, setTarget] = useState('');
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    props.onMove(target === '' ? null : target);
  };

  return (
    <form aria-label="Move page" onSubmit={handleSubmit}>
      <label htmlFor="move-page-parent">Move selected page under</label>
      <select
        id="move-page-parent"
        value={target}
        onChange={(event) => setTarget(event.currentTarget.value)}
      >
        <option value="">Root (top level)</option>
        {moveTargetPages(props.pages, props.movingPageId).map((page) => (
          <option value={page.id} key={page.id}>
            {pageDisplayTitle(page.title)}
          </option>
        ))}
      </select>
      <button type="submit" disabled={props.disabled}>
        Move
      </button>
    </form>
  );
}

export const MovePageForm = MoveForm;

interface DeletePageFormProps {
  readonly disabled: boolean;
  readonly onDelete: () => void;
}

export function DeletePageForm(props: DeletePageFormProps) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    props.onDelete();
  };

  return (
    <form aria-label="Delete page" onSubmit={handleSubmit}>
      <button type="submit" disabled={props.disabled}>
        Delete page
      </button>
    </form>
  );
}
