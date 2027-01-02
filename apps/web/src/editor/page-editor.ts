import { Editor, Extension } from '@tiptap/core';
import type { Extensions } from '@tiptap/core';
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration';
import { Plugin } from '@tiptap/pm/state';
import type * as Y from 'yjs';
import { CONTENT_FIELD } from '../page-content-sync.js';
import type { PageFileAccess } from '../page-file-access.js';
import { BlockKeys } from './block-keys.js';
import { BreadcrumbViews } from './breadcrumb.js';
import { ChildPageViews } from './child-page.js';
import { CommentHighlights } from './comment-highlights.js';
import { FileHandling } from './file-handling.js';
import { PageMentionViews } from './page-mentions.js';
import type { MentionState } from '../page-mentions.js';
import { PasteStructure } from './paste.js';
import { PlaceholderText } from './placeholder.js';
import { readableContent, readableExtensions } from './readable-content.js';
import { RemoteChanges } from './remote-changes.js';
import { NODE_NAMES, documentExtensions } from './schema.js';
import { storeSchemaVersion } from './schema-guard.js';
import { TitleExit } from './title-exit.js';
import { TrailingParagraph } from './trailing-paragraph.js';
import { syncControls } from './view-controls.js';

/** Turns the controls inside the page off when it becomes read-only. */
const ReadOnlyControls = Extension.create({
  name: 'readOnlyControls',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        view: (view) => {
          let wasEditable = true;
          const update = (): void => {
            if (!view.editable || !wasEditable) syncControls(view);
            wasEditable = view.editable;
          };
          update();
          return { update };
        },
      }),
    ];
  },
});

function collaboration(doc: Y.Doc): Extensions {
  return [
    Collaboration.configure({
      document: doc,
      field: CONTENT_FIELD,
      // Undo removes the blocks that this user added. If another person wrote in one of them, it
      // stays with their text.
      yUndoOptions: { protectedNodes: new Set<string>(NODE_NAMES) },
    }),
  ];
}

function pageViews(pages: MentionState | undefined): Extensions {
  if (pages === undefined) return [];
  return [
    PageMentionViews.configure({ state: pages }),
    ChildPageViews.configure({ pages }),
    BreadcrumbViews.configure({ pages }),
  ];
}

export interface PageEditorOptions {
  readonly element: HTMLElement;
  readonly doc: Y.Doc;
  readonly editable: boolean;
  /** The uploaded files of the page. Without it they are only named. */
  readonly files?: PageFileAccess;
  readonly onExitStart?: () => void;
  /** Titles, access and opening of the pages that mentions, child pages and breadcrumbs name. */
  readonly mentions?: MentionState;
}

/**
 * The editor of a page. It deletes content that the schema does not know from `doc`, so it must
 * only exist while a `SchemaGuard` has found nothing.
 */
export function createPageEditor(options: PageEditorOptions): Editor {
  const { element, doc, editable, files = null, onExitStart, mentions } = options;
  const editor = new Editor({
    element,
    editable,
    extensions: [
      RemoteChanges,
      ...collaboration(doc),
      ...documentExtensions,
      ...pageViews(mentions),
      TrailingParagraph,
      PlaceholderText,
      FileHandling.configure({ files }),
      PasteStructure,
      BlockKeys,
      CommentHighlights,
      ReadOnlyControls,
      ...(onExitStart === undefined ? [] : [TitleExit.configure({ onExit: onExitStart })]),
    ],
  });
  editor.on('beforeTransaction', ({ transaction, nextState }) => {
    if (nextState.doc !== editor.state.doc && !isChangeOrigin(transaction)) {
      storeSchemaVersion(doc);
    }
  });
  return editor;
}

/** A view of a page that this version must not edit. It is not connected to `fragment`. */
export function createPageReader(
  element: HTMLElement,
  fragment: Y.XmlFragment,
  files: PageFileAccess | null = null,
  mentions?: MentionState,
): Editor {
  return new Editor({
    element,
    editable: false,
    extensions: [
      ...readableExtensions,
      ...pageViews(mentions),
      FileHandling.configure({ files }),
      ReadOnlyControls,
    ],
    content: readableContent(fragment),
  });
}
