import type { ReactElement } from 'react';
import type { BlockChange, ComparedBlock, DocumentComparison, TextPart } from '@notnote/editor';
import { blockName, changedBlocks, countBlocks, nodeText } from '../page-history.js';

/** A longer list helps nobody to decide, and every entry costs time to draw. */
const MAX_BLOCKS = 100;
const MAX_TEXT = 600;
/** How much of an unchanged text stays on each side of a change. */
const CONTEXT = 60;

const STATE_LABELS = {
  added: 'Added',
  removed: 'Removed',
  changed: 'Changed',
  moved: 'Moved',
  same: 'Same',
} as const satisfies Record<ComparedBlock['state'], string>;

const CHANGE_LABELS = {
  type: 'block type',
  attributes: 'settings',
  marks: 'formatting',
  text: 'text',
  content: 'embedded content',
} as const satisfies Record<BlockChange, string>;

/** Cuts by characters as a reader sees code points, so no emoji is cut in half. */
function shorten(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  return `${[...text].slice(0, MAX_TEXT).join('')}…`;
}

function shortenSame(text: string, isFirst: boolean, isLast: boolean): string {
  if (text.length <= CONTEXT * 3) return text;
  const characters = [...text];
  const start = isFirst ? '' : characters.slice(0, CONTEXT).join('');
  const end = isLast ? '' : characters.slice(-CONTEXT).join('');
  return `${start}…${end}`;
}

function ChangedText({ parts }: { readonly parts: readonly TextPart[] }): ReactElement {
  return (
    <>
      {parts.map(({ state, text }, index) => {
        if (state === 'added') return <ins key={index}>{shorten(text)}</ins>;
        if (state === 'removed') return <del key={index}>{shorten(text)}</del>;
        return (
          <span key={index}>{shortenSame(text, index === 0, index === parts.length - 1)}</span>
        );
      })}
    </>
  );
}

function DiffBlock({ block }: { readonly block: ComparedBlock }): ReactElement | null {
  const { state, parts, changes } = block;
  const node = (block.after ?? block.before)?.node;
  if (node === undefined) return null;
  const text = nodeText(node);
  return (
    <li className="nn-diff-block" data-testid="diff-block" data-state={state}>
      <span className="nn-diff-state">{STATE_LABELS[state]}</span>
      <div className="nn-diff-text">
        {parts.length > 0 ? (
          <ChangedText parts={parts} />
        ) : text.trim() === '' ? (
          <span className="nn-muted">No text ({blockName(node)})</span>
        ) : (
          shorten(text)
        )}
      </div>
      {changes.some((change) => change !== 'text') ? (
        <span className="nn-diff-changes">
          Different: {changes.map((change) => CHANGE_LABELS[change]).join(', ')}
        </span>
      ) : null}
    </li>
  );
}

export interface VersionDiffProps {
  readonly version: string;
  /** From the page on screen to the version. */
  readonly comparison: DocumentComparison;
}

/** What restoring a version would change in the page. */
export function VersionDiff({ version, comparison }: VersionDiffProps): ReactElement {
  const blocks = changedBlocks(comparison);
  const counts = countBlocks(blocks);
  return (
    <div className="nn-version-diff" data-testid="version-diff">
      <h3>{`Changes from current to version ${version}`}</h3>
      {comparison.isSame ? (
        <p className="nn-muted" data-testid="diff-same">
          No differences
        </p>
      ) : (
        <>
          <p className="nn-diff-summary" data-testid="diff-summary">
            {`${counts.changed} changed, ${counts.added} added, ${counts.removed} removed, ${counts.moved} moved`}
          </p>
          <ul className="nn-diff-blocks" aria-label={`Changed blocks in version ${version}`}>
            {blocks.slice(0, MAX_BLOCKS).map((block, index) => (
              <DiffBlock key={index} block={block} />
            ))}
          </ul>
          {blocks.length > MAX_BLOCKS ? (
            <p className="nn-muted" data-testid="diff-more">
              {`Only the first ${MAX_BLOCKS} of ${blocks.length} changes are shown.`}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
