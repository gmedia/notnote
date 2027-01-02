import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { showEquation } from '../../editor/equation.js';
import { textOf } from '../../editor/file-blocks.js';
import { insertLeaf, updateLeaf } from '../../editor/insert-blocks.js';
import type { TrackedPlace } from '../../editor/insert-blocks.js';
import { useBlockForm } from './use-block-form.js';

interface EquationFormProps {
  readonly value: string;
  readonly submitLabel: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit: (value: string) => void;
  readonly onClose: () => void;
}

function EquationForm(props: EquationFormProps): ReactElement {
  const { submitLabel, onChange, onSubmit, onClose } = props;
  const id = useId();
  const [value, setValue] = useState(props.value);
  const [isMissing, setMissing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  // `autoFocus` comes too early: the form is hidden until its place was measured.
  useEffect(() => field.current?.focus(), []);
  useLayoutEffect(() => {
    if (preview.current !== null) showEquation(preview.current, value);
  }, [value]);
  const submit = (event?: FormEvent): void => {
    event?.preventDefault();
    if (value.trim() === '') setMissing(true);
    else onSubmit(value.trim());
  };
  return (
    <form
      className="nn-address-form nn-equation-form"
      aria-label="Equation"
      data-testid="equation-form"
      noValidate
      onSubmit={submit}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) submit(event);
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
    >
      <label htmlFor={`${id}-tex`}>Equation in TeX</label>
      <textarea
        ref={field}
        id={`${id}-tex`}
        rows={3}
        spellCheck={false}
        value={value}
        placeholder="E = mc^2"
        aria-invalid={isMissing}
        aria-describedby={isMissing ? `${id}-error` : undefined}
        onChange={(event) => {
          setValue(event.target.value);
          setMissing(false);
          onChange(event.target.value);
        }}
      />
      <div
        ref={preview}
        className="nn-equation-body nn-equation-preview"
        role="group"
        aria-label="Preview"
        data-testid="equation-preview"
      />
      {isMissing ? (
        <p id={`${id}-error`} role="alert" className="nn-address-error">
          Enter an equation.
        </p>
      ) : null}
      <div className="nn-address-actions">
        <button type="submit">{submitLabel}</button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface EquationPanelProps {
  readonly editor: Editor;
  /** Where a new equation goes. Null while none was chosen in the menu. */
  readonly place: TrackedPlace | null;
  readonly onInserted: () => void;
}

const isEquation = (name: string): boolean => name === 'equation';

/** Asks for the TeX of an equation, for a new one and for one in the page. */
export function EquationPanel(props: EquationPanelProps): ReactElement | null {
  const { editor, place, onInserted } = props;
  /** What was typed, or null while it is the same as in the page. */
  const draft = useRef<string | null>(null);
  const form = useBlockForm({
    editor,
    isFor: isEquation,
    place,
    onEnd: () => {
      draft.current = null;
      onInserted();
    },
    staysOpen: () => draft.current !== null,
  });
  const { block, end } = form;
  if (!form.isOpen) return null;

  const stored = textOf(block?.node.attrs ?? {}, 'expression');
  const save = (expression: string): void => {
    if (place !== null) insertLeaf(editor, place.pos, 'equation', { expression });
    else if (block !== null) updateLeaf(editor, block, { expression });
    end();
  };
  return (
    <div ref={form.ref} className="nn-floating nn-panel" style={form.style}>
      <EquationForm
        key={form.key}
        value={stored}
        submitLabel={place === null ? 'Save equation' : 'Insert equation'}
        onChange={(value) => {
          draft.current = value === stored ? null : value;
        }}
        onSubmit={save}
        onClose={() => {
          end();
          editor.view.focus();
        }}
      />
    </div>
  );
}
