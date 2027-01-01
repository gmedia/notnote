import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import type * as Y from 'yjs';
import { createPageReader } from '../../editor/page-editor.js';
import type { Incompatibility } from '../../editor/schema-guard.js';
import type { PageFileAccess } from '../../page-file-access.js';
import type { MentionState } from '../../page-mentions.js';

const RENDER_DELAY_MS = 250;

interface PageReaderProps {
  readonly fragment: Y.XmlFragment;
  readonly reason: Incompatibility;
  /** The uploaded files of the page. Without it they are only named. */
  readonly files?: PageFileAccess;
  readonly mentions?: MentionState;
}

/**
 * Shows a page that a newer version of NotNote wrote. It reads the document and never writes to
 * it, so that nothing is lost. Changes of other people still appear.
 */
export function PageReader({ fragment, reason, files, mentions }: PageReaderProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    let reader = createPageReader(element, fragment, files, mentions);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const render = (): void => {
      timer = undefined;
      reader.destroy();
      element.replaceChildren();
      reader = createPageReader(element, fragment, files, mentions);
    };
    const onChange = (): void => {
      timer ??= setTimeout(render, RENDER_DELAY_MS);
    };
    fragment.observeDeep(onChange);
    return () => {
      clearTimeout(timer);
      fragment.unobserveDeep(onChange);
      reader.destroy();
    };
  }, [fragment, files, mentions]);
  return (
    <>
      <div
        role="alert"
        className="nn-notice"
        data-testid="content-newer-version"
        data-reason={reason.kind}
      >
        This page was edited with a newer version of NotNote. You can read it here, but not edit it,
        so that nothing in it is lost. Reload this tab to get the new version.
      </div>
      <div data-testid="content-reader" ref={host} />
    </>
  );
}
