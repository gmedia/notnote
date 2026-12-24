const QUOTE = '"'.charCodeAt(0);
const COMMA = ','.charCodeAt(0);
const LINE_FEED = '\n'.charCodeAt(0);
const CARRIAGE_RETURN = '\r'.charCodeAt(0);
const BYTE_ORDER_MARK = 0xfeff;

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

export function readHeader(csv: string): string[] | undefined {
  const names: string[] = [];
  let name = '';
  let fieldStart = csv.charCodeAt(0) === BYTE_ORDER_MARK ? 1 : 0;
  let isQuoted = false;

  for (let index = fieldStart; index < csv.length; index += 1) {
    const code = csv.charCodeAt(index);
    if (isQuoted) {
      if (code !== QUOTE) {
        name += csv.charAt(index);
      } else if (csv.charCodeAt(index + 1) === QUOTE) {
        name += '"';
        index += 1;
      } else {
        isQuoted = false;
      }
    } else if (code === QUOTE && index === fieldStart) {
      isQuoted = true;
    } else if (code === COMMA) {
      names.push(name);
      name = '';
      fieldStart = index + 1;
    } else if (code === LINE_FEED || code === CARRIAGE_RETURN) {
      break;
    } else {
      name += csv.charAt(index);
    }
  }
  names.push(name);

  return isQuoted ? undefined : names.filter((text) => text !== '');
}
