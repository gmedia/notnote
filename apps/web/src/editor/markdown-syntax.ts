/** The signs of Markdown at the start of a line, and what tells it from other text. */

export const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/;
export const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
export const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
export const QUOTE = /^ {0,3}> ?(.*)$/;
export const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:( +)(.*))?$/;
export const TASK = /^\[([ xX])\](?: +(.*))?$/;
export const IMAGE = /^ {0,3}!\[([^\]]*)\]\(\s*<?([^\s<>)]+)>?(?:\s+"[^"]*")?\s*\)\s*$/;
export const TABLE_RULE = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
export const INDENTED = /^ {4}/;

const BLOCK_SIGNS = [
  HEADING,
  /^ {0,3}(`{3,}|~{3,})/,
  /^ {0,3}> /,
  /^ *(?:[-*+]|\d{1,9}[.)]) +\S/,
  RULE,
  IMAGE,
  /^<aside>$/,
];
const INLINE_SIGNS = [
  /\[[^\]\n]+\]\((?:https?:|mailto:)[^)\s]+\)/,
  /\*\*[^\s*](?:[^*\n]*[^\s*])?\*\*/,
  /~~[^\s~](?:[^~\n]*[^\s~])?~~/,
  /(?:^|\s)`[^`\n]+`/,
];

/** Whether plain text has marks of Markdown, so that reading it as Markdown is what a user wants. */
export function looksLikeMarkdown(text: string): boolean {
  const lines = text.split(/\r\n?|\n/);
  return (
    lines.some((line) => BLOCK_SIGNS.some((sign) => sign.test(line))) ||
    lines.some((line, index) => line.includes('|') && TABLE_RULE.test(lines[index + 1] ?? 'x')) ||
    INLINE_SIGNS.some((sign) => sign.test(text))
  );
}
