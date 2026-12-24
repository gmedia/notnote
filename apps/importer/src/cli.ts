#!/usr/bin/env node
import { APP_NAME, NotNoteError } from '@notnote/shared';
import { listAttachments, type ExportedAttachment } from './attachments.js';
import {
  listDatabases,
  listProperties,
  type DatabaseProperties,
  type DatabaseProperty,
  type ExportedDatabase,
} from './databases.js';
import { inspectExport, type ExportInspection } from './inspect.js';
import { listPages, type ExportedPage } from './pages.js';

const VALUE_COLUMN = 14;
const NOTION_ADDRESS_START = 'https://app.notion.com/p/';

export interface Output {
  write(text: string): unknown;
}

export interface CliOutput {
  readonly stdout: Output;
  readonly stderr: Output;
}

export function usage(): string {
  return [
    `${APP_NAME} importer`,
    '',
    'Usage:',
    '  notnote-import inspect <folder>',
    '  notnote-import inspect <export.zip>',
    '  notnote-import pages <folder>',
    '  notnote-import pages <export.zip>',
    '  notnote-import databases <folder>',
    '  notnote-import databases <export.zip>',
    '  notnote-import properties <folder>',
    '  notnote-import properties <export.zip>',
    '  notnote-import attachments <folder>',
    '  notnote-import attachments <export.zip>',
    '  notnote-import plan   --source notion --workspace <id>',
    '  notnote-import extract --job <id>',
    '  notnote-import verify  --job <id>',
    '',
    'Only inspect, pages, databases, properties and attachments work so far. The other commands follow in Phase 0/1.',
  ].join('\n');
}

export function runCli(argv: readonly string[], output: CliOutput = process): number {
  const [command, ...args] = argv;

  if (command === '--help' || command === '-h' || command === undefined) {
    output.stdout.write(`${usage()}\n`);
    return 0;
  }

  if (command === 'inspect') {
    return runInspect(args, output);
  }
  if (command === 'pages') {
    return runPages(args, output);
  }
  if (command === 'databases') {
    return runDatabases(args, output);
  }
  if (command === 'properties') {
    return runProperties(args, output);
  }
  if (command === 'attachments') {
    return runAttachments(args, output);
  }

  output.stderr.write(`Unknown command: ${command}\n\n${usage()}\n`);
  return 1;
}

function runInspect(args: readonly string[], { stdout, stderr }: CliOutput): number {
  const inspection = readExport(args, stderr, inspectExport);
  if (inspection === undefined) {
    return 1;
  }

  stdout.write(`${inspectionReport(inspection)}\n`);
  const { missing, expiring, outside } = inspection;
  return missing.length + expiring.length + outside.length === 0 ? 0 : 2;
}

function runPages(args: readonly string[], { stdout, stderr }: CliOutput): number {
  const pages = readExport(args, stderr, listPages);
  if (pages === undefined) {
    return 1;
  }

  stdout.write(`${pagesReport(pages)}\n`);
  return 0;
}

function runDatabases(args: readonly string[], { stdout, stderr }: CliOutput): number {
  const databases = readExport(args, stderr, listDatabases);
  if (databases === undefined) {
    return 1;
  }

  stdout.write(`${databasesReport(databases)}\n`);
  return 0;
}

function runProperties(args: readonly string[], { stdout, stderr }: CliOutput): number {
  const databases = readExport(args, stderr, listProperties);
  if (databases === undefined) {
    return 1;
  }

  stdout.write(`${propertiesReport(databases)}\n`);
  return 0;
}

function runAttachments(args: readonly string[], { stdout, stderr }: CliOutput): number {
  const attachments = readExport(args, stderr, listAttachments);
  if (attachments === undefined) {
    return 1;
  }

  stdout.write(`${attachmentsReport(attachments)}\n`);
  return 0;
}

function readExport<T>(
  args: readonly string[],
  stderr: Output,
  read: (path: string) => T,
): T | undefined {
  const [path, ...rest] = args;
  if (!path || rest.length > 0) {
    stderr.write(`${usage()}\n`);
    return undefined;
  }

  try {
    return read(path);
  } catch (error) {
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    stderr.write(`${escapeControlCharacters(error.message)}\n`);
    return undefined;
  }
}

function pagesReport(pages: readonly ExportedPage[]): string {
  const lines = pages.map(pageLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(pagesTotal(pages.length));
  return lines.join('\n');
}

function pageLine({ title, id, folder }: ExportedPage): string {
  const place = folder === '' ? '' : ` (in: ${folder})`;
  return `Page: ${title} -> ${NOTION_ADDRESS_START}${id}${place}`;
}

function pagesTotal(pages: number): string {
  return `${'Pages:'.padEnd(VALUE_COLUMN)}${pages} (including database rows)`;
}

function databasesReport(databases: readonly ExportedDatabase[]): string {
  const lines = databases.map(databaseLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(`${'Databases:'.padEnd(VALUE_COLUMN)}${databases.length}`);
  return lines.join('\n');
}

function databaseLine({ title, id, rows, dataSources }: ExportedDatabase): string {
  const sources = dataSources > 1 ? `, data sources: ${dataSources}` : '';
  return `Database: ${title} -> ${NOTION_ADDRESS_START}${id} (rows: ${rows}${sources})`;
}

function propertiesReport(databases: readonly DatabaseProperties[]): string {
  const lines = databases.flatMap(propertyLines).map(escapeControlCharacters);
  const total = lines.length;
  const withType = databases
    .flatMap(({ properties }) => properties)
    .filter(({ type }) => type !== undefined).length;
  if (total > 0) {
    lines.push('');
  }
  lines.push(
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases.length}`,
    `${'Properties:'.padEnd(VALUE_COLUMN)}${total}`,
    `${'With type:'.padEnd(VALUE_COLUMN)}${withType}`,
  );
  return lines.join('\n');
}

function propertyLines({ title, id, properties }: DatabaseProperties): string[] {
  return properties.map((property) => `Property: ${title} ${id} -> ${propertyText(property)}`);
}

function propertyText({ name, type }: DatabaseProperty): string {
  return type === undefined ? name : `${name} (type: ${type})`;
}

function attachmentsReport(attachments: readonly ExportedAttachment[]): string {
  const lines = attachments.map(attachmentLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const bytes = attachments.reduce((total, { size }) => total + size, 0);
  lines.push(attachmentsTotal(attachments.length), `${'Bytes:'.padEnd(VALUE_COLUMN)}${bytes}`);
  return lines.join('\n');
}

function attachmentLine({ path, size }: ExportedAttachment): string {
  return `Attachment: ${path} (bytes: ${size})`;
}

function attachmentsTotal(attachments: number): string {
  return `${'Attachments:'.padEnd(VALUE_COLUMN)}${attachments}`;
}

function inspectionReport({
  pages,
  databases,
  attachments,
  localLinks,
  missing,
  expiring,
  outside,
}: ExportInspection): string {
  const lines = [
    ...missing.map(({ page, target }) => `Missing: ${page} -> ${target}`),
    ...expiring.map(({ page, address }) => `Expiring: ${page} -> ${address}`),
    ...outside.map(({ page, address }) => `Outside: ${page} -> ${address}`),
  ].map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    pagesTotal(pages),
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases}`,
    attachmentsTotal(attachments),
    `${'Local links:'.padEnd(VALUE_COLUMN)}${localLinks}, ${missing.length} missing`,
  );
  if (expiring.length > 0) {
    lines.push(
      `${'Expiring:'.padEnd(VALUE_COLUMN)}${expiring.length} (links to Notion's file servers)`,
    );
  }
  if (outside.length > 0) {
    lines.push(
      `${'Outside:'.padEnd(VALUE_COLUMN)}${outside.length} (links to Notion pages that are not in this folder)`,
    );
  }
  return lines.join('\n');
}

function escapeControlCharacters(text: string): string {
  return text.replace(
    /\p{Cc}/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

const isEntrypoint = process.argv[1]?.endsWith('cli.js') ?? false;
if (isEntrypoint) {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') {
      throw error;
    }
  });
  process.exitCode = runCli(process.argv.slice(2));
}
