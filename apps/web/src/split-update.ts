import * as Y from 'yjs';

type Struct = ReturnType<typeof Y.decodeUpdate>['structs'][number];
type DeleteSet = ReturnType<typeof Y.decodeUpdate>['ds'];

/** One change, or one section of a long text, as it is written in an update. */
interface Piece {
  readonly client: number;
  readonly clock: number;
  readonly bytes: Uint8Array;
}

const PIECE_CHARS = 64 * 1024;
/** Short, because the last part holds the first piece of every client. */
const FIRST_PIECE_CHARS = 1024;
/** Upper bound for the numbers in front of the pieces of one client. */
const HEADER_BYTES = 32;

function varUint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 127) {
    bytes.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return bytes;
}

function encodeDeletions({ clients }: DeleteSet): Uint8Array {
  const chunks = [varUint(clients.size)];
  for (const [client, ranges] of clients) {
    chunks.push(varUint(client), varUint(ranges.length));
    for (const { clock, len } of ranges) chunks.push(varUint(clock), varUint(len));
  }
  return Uint8Array.from(chunks.flat());
}

const NO_DELETIONS = Uint8Array.of(0);

function toPiece(struct: Struct): Piece {
  const encoder = new Y.UpdateEncoderV1();
  struct.write(encoder, 0);
  return { client: struct.id.client, clock: struct.id.clock, bytes: encoder.toUint8Array() };
}

/** Cuts a long text like Yjs does when somebody types in the middle of it. */
function cutStruct(struct: Struct, isFirst: boolean): Piece[] {
  if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) {
    return [toPiece(struct)];
  }
  const { id, origin, rightOrigin, parent, parentSub } = struct;
  const text = struct.content.str;
  if (text.length <= FIRST_PIECE_CHARS) return [toPiece(struct)];
  const pieces: Piece[] = [];
  let start = 0;
  while (start < text.length) {
    const size = isFirst && start === 0 ? FIRST_PIECE_CHARS : PIECE_CHARS;
    let end = Math.min(text.length, start + size);
    // Half of a surrogate pair cannot be written as UTF-8, so the character would be lost.
    if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1)) && end < text.length) end += 1;
    const section = new Y.Item(
      Y.createID(id.client, id.clock + start),
      null,
      start === 0 ? origin : Y.createID(id.client, id.clock + start - 1),
      null,
      rightOrigin,
      parent,
      parentSub,
      new Y.ContentString(text.slice(start, end)),
    );
    pieces.push(toPiece(section));
    start = end;
  }
  return pieces;
}

/** Collects pieces from the last one to the first one of each client. */
class Part {
  private readonly runs = new Map<number, Piece[]>();
  private size: number;

  constructor(private readonly deletions: Uint8Array) {
    this.size = HEADER_BYTES + deletions.byteLength;
  }

  get isEmpty(): boolean {
    return this.runs.size === 0;
  }

  add(piece: Piece, maxBytes: number): boolean {
    const run = this.runs.get(piece.client);
    const size = this.size + piece.bytes.byteLength + (run === undefined ? HEADER_BYTES : 0);
    if (size > maxBytes) return false;
    this.size = size;
    if (run === undefined) this.runs.set(piece.client, [piece]);
    else run.push(piece);
    return true;
  }

  encode(): Uint8Array {
    const chunks: Uint8Array[] = [Uint8Array.from(varUint(this.runs.size))];
    for (const [client, reversed] of this.runs) {
      const run = [...reversed].reverse();
      const start = run[0]?.clock ?? 0;
      chunks.push(Uint8Array.from([run.length, client, start].flatMap(varUint)));
      for (const { bytes } of run) chunks.push(bytes);
    }
    chunks.push(this.deletions);
    const update = new Uint8Array(chunks.reduce((sum, { byteLength }) => sum + byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      update.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return update;
  }
}

/**
 * Splits an update into parts of at most `maxBytes`, to be stored in the returned order. Returns
 * null if that is impossible or takes more than `maxParts`.
 *
 * The beginning is stored last. Yjs parks changes whose predecessors are missing, so a reader who
 * has only some of the parts sees the page exactly as it was, and the last part shows everything at
 * once. In the natural order such a reader could see, for example, a list without items; the editor
 * deletes what its schema does not allow, and would do so for everyone.
 *
 * For this, the last part holds the first change of every client, and all deletions. If the server
 * already has the beginning, for example from a save that got no answer, a reader can see the new
 * text early, but never a part of a client's changes without the ones before it.
 */
export function splitUpdate(
  update: Uint8Array,
  maxBytes: number,
  maxParts: number,
): readonly Uint8Array[] | null {
  if (update.byteLength <= maxBytes) return [update];
  if (update.byteLength > maxBytes * maxParts) return null;
  const { structs, ds } = Y.decodeUpdate(update);
  const pieces: Piece[] = [];
  let previous: number | undefined;
  for (const struct of structs) {
    for (const piece of cutStruct(struct, struct.id.client !== previous)) pieces.push(piece);
    previous = struct.id.client;
  }
  const deletions = encodeDeletions(ds);
  if (deletions.byteLength + HEADER_BYTES > maxBytes) return null;
  const last = new Part(deletions);
  const parts: Part[] = [];
  let part = new Part(NO_DELETIONS);
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces[index];
    if (piece === undefined) continue;
    if (pieces[index - 1]?.client !== piece.client) {
      if (!last.add(piece, maxBytes)) return null;
    } else if (!part.add(piece, maxBytes)) {
      parts.push(part);
      part = new Part(NO_DELETIONS);
      if (!part.add(piece, maxBytes)) return null;
    }
  }
  if (!part.isEmpty) parts.push(part);
  parts.push(last);
  return parts.length > maxParts ? null : parts.map((entry) => entry.encode());
}
