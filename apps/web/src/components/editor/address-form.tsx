import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactElement, ReactNode } from 'react';

interface Field {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
}

interface AddressFormProps {
  readonly label: string;
  readonly testId: string;
  /** Without it, only the text can change. */
  readonly address?: Field;
  readonly text?: Field;
  /** A second text, which is only there beside an address. */
  readonly description?: Field;
  readonly submitLabel: string;
  readonly error: string;
  /** Another way to answer, shown above the fields. */
  readonly children?: ReactNode;
  /** Returns false if the address cannot be used. */
  readonly onSubmit: (address: string, text: string, description: string) => boolean;
  readonly onClose: () => void;
}

/** Asks for an address, and for texts if there are more fields. */
export function AddressForm(props: AddressFormProps): ReactElement {
  const { label, testId, address, text, description, submitLabel, error } = props;
  const { onSubmit, onClose } = props;
  const id = useId();
  const [addressValue, setAddress] = useState(address?.value ?? '');
  const [textValue, setText] = useState(text?.value ?? '');
  const [descriptionValue, setDescription] = useState(description?.value ?? '');
  const [isWrong, setWrong] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  // `autoFocus` comes too early: the form is hidden until its place was measured.
  useEffect(() => form.current?.querySelector('input')?.focus(), []);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!onSubmit(addressValue, textValue, descriptionValue)) setWrong(true);
  };
  return (
    <form
      ref={form}
      className="nn-address-form"
      aria-label={label}
      data-testid={testId}
      noValidate
      onSubmit={submit}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
    >
      {props.children}
      {address === undefined ? null : (
        <>
          <label htmlFor={`${id}-address`}>{address.label}</label>
          <input
            id={`${id}-address`}
            type="url"
            value={addressValue}
            placeholder={address.placeholder}
            aria-invalid={isWrong}
            aria-describedby={isWrong ? `${id}-error` : undefined}
            onChange={(event) => {
              setAddress(event.target.value);
              setWrong(false);
            }}
          />
        </>
      )}
      {text === undefined ? null : (
        <>
          <label htmlFor={`${id}-text`}>{text.label}</label>
          <input
            id={`${id}-text`}
            type="text"
            value={textValue}
            placeholder={text.placeholder}
            onChange={(event) => setText(event.target.value)}
          />
        </>
      )}
      {description === undefined ? null : (
        <>
          <label htmlFor={`${id}-description`}>{description.label}</label>
          <input
            id={`${id}-description`}
            type="text"
            value={descriptionValue}
            placeholder={description.placeholder}
            onChange={(event) => setDescription(event.target.value)}
          />
        </>
      )}
      {isWrong ? (
        <p id={`${id}-error`} role="alert" className="nn-address-error">
          {error}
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
