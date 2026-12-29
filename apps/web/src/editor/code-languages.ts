export interface CodeLanguage {
  /** The name in the document and after the backticks of Markdown. */
  readonly id: string;
  readonly label: string;
}

export const CODE_LANGUAGES: readonly CodeLanguage[] = [
  { id: 'bash', label: 'Bash' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'csharp', label: 'C#' },
  { id: 'css', label: 'CSS' },
  { id: 'diff', label: 'Diff' },
  { id: 'docker', label: 'Dockerfile' },
  { id: 'go', label: 'Go' },
  { id: 'graphql', label: 'GraphQL' },
  { id: 'html', label: 'HTML' },
  { id: 'java', label: 'Java' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'json', label: 'JSON' },
  { id: 'kotlin', label: 'Kotlin' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'php', label: 'PHP' },
  { id: 'python', label: 'Python' },
  { id: 'ruby', label: 'Ruby' },
  { id: 'rust', label: 'Rust' },
  { id: 'sql', label: 'SQL' },
  { id: 'swift', label: 'Swift' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'xml', label: 'XML' },
  { id: 'yaml', label: 'YAML' },
];

/** The languages to choose from. One that the list does not know stays selectable. */
export function languageChoices(current: string | null): readonly CodeLanguage[] {
  if (current === null || CODE_LANGUAGES.some(({ id }) => id === current)) return CODE_LANGUAGES;
  return [...CODE_LANGUAGES, { id: current, label: current }];
}

const ALIASES: Readonly<Record<string, string>> = {
  'c#': 'csharp',
  'c++': 'cpp',
  cs: 'csharp',
  dockerfile: 'docker',
  golang: 'go',
  js: 'javascript',
  jsx: 'javascript',
  kt: 'kotlin',
  md: 'markdown',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  sh: 'bash',
  shell: 'bash',
  ts: 'typescript',
  tsx: 'typescript',
  yml: 'yaml',
  zsh: 'bash',
};

const NO_LANGUAGE: ReadonlySet<string> = new Set(['', 'plain', 'plain text', 'plaintext', 'text']);

/** Reads the language of pasted code. A name that is not in the list is kept. */
export function readLanguage(value: string | null | undefined): string | null {
  const name = (value ?? '').trim().toLowerCase();
  if (NO_LANGUAGE.has(name)) return null;
  return Object.hasOwn(ALIASES, name) ? (ALIASES[name] ?? name) : name;
}
