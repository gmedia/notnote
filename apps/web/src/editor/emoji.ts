const ICON =
  /^\s*(\p{Extended_Pictographic}[\u{fe0f}\u{200d}\p{Emoji_Modifier}\p{Extended_Pictographic}]*)\s*/u;

/** Splits the emoji at the start of a text from the rest. */
export function splitIcon(text: string): { readonly icon: string | null; readonly rest: string } {
  const match = ICON.exec(text);
  return { icon: match?.[1] ?? null, rest: match === null ? text : text.slice(match[0].length) };
}
