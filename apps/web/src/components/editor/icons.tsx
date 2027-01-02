import type { ReactElement } from 'react';

/** Paths on a grid of 16 by 16, drawn with a line. */
const PATHS = {
  paragraph: 'M10 3v10M7 3v10M12 3H6.5a2.5 2.5 0 0 0 0 5H7',
  heading1: 'M2 4v8M7 4v8M2 8h5M10.5 6.5 12.5 5v7',
  heading2: 'M2 4v8M7 4v8M2 8h5M10 6.5a1.7 1.7 0 0 1 3.4 0c0 1.6-3.4 3-3.4 5.5H14',
  heading3: 'M2 4v8M7 4v8M2 8h5M10 5h3.5l-2 2.7a2.1 2.1 0 1 1-1.8 3.4',
  blockquote: 'M3 3v10M6.5 5H13M6.5 8H13M6.5 11H11',
  codeBlock: 'M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M9 3.5l-2 9',
  horizontalRule: 'M2 8h12M5 4h6M5 12h6',
  bulletList: 'M3 4.5h.01M3 8h.01M3 11.5h.01M6 4.5h7.5M6 8h7.5M6 11.5h7.5',
  orderedList:
    'M2.5 3.5 3.5 3v3M2.3 9.7c.3-1 1.8-.8 1.7.2 0 .7-1.7 1.3-1.7 2.1H4M7 4.5h6.5M7 11h6.5',
  taskList: 'M2.5 3.5h4v4h-4zM2.8 11l1.3 1.3 2.4-2.6M9 5.5h5M9 11h5',
  toggle: 'M3 5l3 3-3 3zM8.5 5H14M8.5 8H14M8.5 11H12',
  callout: 'M2.5 3.5h11v9h-11zM5 6.5v.01M5 8.5v1.5M7.5 7H11M7.5 9.5H11',
  columns2: 'M2.5 3.5h11v9h-11zM8 3.5v9',
  columns3: 'M2.5 3.5h11v9h-11zM6.2 3.5v9M9.8 3.5v9',
  childPage: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3M6 8.5h4M6 11h3',
  bookmark: 'M4.5 2.5h7v11L8 10.5l-3.5 3z',
  image: 'M2.5 3.5h11v9h-11zM2.5 11l3-3 2.5 2.5L10 8.5l3.5 3M10.5 6h.01',
  file: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3',
  video: 'M2.5 3.5h11v9h-11zM7 6l3 2-3 2z',
  audio: 'M2.5 6.5v3h2L8 12.5v-9L4.5 6.5zM10.3 6a2.8 2.8 0 0 1 0 4M12 4.2a5.4 5.4 0 0 1 0 7.6',
  pdf: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3M6 11.5v-3h1a.9.9 0 0 1 0 1.8H6',
  equation: 'M12 4V3H4l4 5-4 5h8v-1',
  tableOfContents: 'M2.5 4h7M4.5 8h7M4.5 12h7M12 4h1.5M13 8h.5M13 12h.5',
  breadcrumb: 'M3.5 4.5 7 8l-3.5 3.5M9 4.5 12.5 8 9 11.5',
  table: 'M2.5 3.5h11v9h-11zM2.5 6.5h11M2.5 9.5h11M6.2 6.5v6M9.8 6.5v6',
  bold: 'M5 3h3.5a2.4 2.4 0 0 1 0 5H5zM5 8h4.2a2.5 2.5 0 0 1 0 5H5z',
  italic: 'M7 3h4M5 13h4M9.5 3l-3 10',
  underline: 'M4.5 3v4.5a3.5 3.5 0 0 0 7 0V3M4 13.5h8',
  strike:
    'M2.5 8h11M11 5c-.4-1.3-1.5-2-3-2-1.7 0-3 .8-3 2.2M5 11c.4 1.3 1.5 2 3 2 1.7 0 3-.8 3-2.3',
  code: 'M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3',
  link: 'M6.5 9.5l3-3M7.5 4.5 9 3a2.8 2.8 0 0 1 4 4l-1.5 1.5M8.5 11.5 7 13a2.8 2.8 0 0 1-4-4l1.5-1.5',
  color: 'M4 11 8 3l4 8M5.5 8.5h5M3 13.5h10',
  handle: 'M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  duplicate: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  delete: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 8.5h6l.5-8.5',
  undo: 'M5.5 3 2.5 6l3 3M2.5 6H10a3.5 3.5 0 0 1 0 7H7',
  redo: 'M10.5 3l3 3-3 3M13.5 6H6a3.5 3.5 0 0 0 0 7h3',
  comment: 'M14 7.5A5.5 5.5 0 0 1 8.5 13H2.5l1.3-2.2A5.5 5.5 0 1 1 14 7.5z',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { readonly name: IconName }): ReactElement {
  return (
    <svg
      className="nn-icon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
