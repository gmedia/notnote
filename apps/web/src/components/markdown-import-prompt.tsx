import type { ReactElement } from 'react';
import { Icon } from './icons.js';

export interface MarkdownImportPromptProps {
  readonly onOpen: () => void;
  readonly variant: 'empty-page' | 'empty-state';
}

/** The visible way into Markdown import on an empty page or workspace. */
export function MarkdownImportPrompt(props: MarkdownImportPromptProps): ReactElement {
  return (
    <div
      className={`nn-markdown-prompt nn-markdown-prompt-${props.variant}`}
      data-testid="markdown-import-prompt"
    >
      <p>Drop .md files here, or</p>
      <button type="button" className="nn-button" onClick={props.onOpen}>
        <Icon name="download" />
        Import Markdown
      </button>
    </div>
  );
}
