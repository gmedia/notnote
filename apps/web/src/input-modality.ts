let byKeyboard = false;

const onKey = (): void => {
  byKeyboard = true;
};
const onPointer = (): void => {
  byKeyboard = false;
};

/** Follows whether the user works with the keyboard. Returns how to stop. */
export function watchInputModality(): () => void {
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onPointer, true);
  return () => {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onPointer, true);
  };
}

export function isKeyboardUser(): boolean {
  return byKeyboard;
}
