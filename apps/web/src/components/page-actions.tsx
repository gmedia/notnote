import type { FormEvent } from 'react';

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
