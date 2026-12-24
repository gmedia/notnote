const QUOTE = '"'.charCodeAt(0);
const LINE_FEED = '\n'.charCodeAt(0);

export function countRows(csv: string): number {
  let records = 0;
  let recordStart = 0;
  let isQuoted = false;

  for (let index = 0; index < csv.length; index += 1) {
    const code = csv.charCodeAt(index);
    if (code === QUOTE) {
      isQuoted = !isQuoted;
    } else if (code === LINE_FEED && !isQuoted) {
      records += 1;
      recordStart = index + 1;
    }
  }
  if (recordStart < csv.length) {
    records += 1;
  }

  return Math.max(records - 1, 0);
}
