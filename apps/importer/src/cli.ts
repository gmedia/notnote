#!/usr/bin/env node
import { APP_NAME, NotNoteError } from '@notnote/shared';
import { inspectExport, type ExportInspection } from './inspect.js';

const VALUE_COLUMN = 14;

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
    '  notnote-import plan   --source notion --workspace <id>',
    '  notnote-import extract --job <id>',
    '  notnote-import verify  --job <id>',
    '',
    'Only inspect works so far. The other commands follow in Phase 0/1.',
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

  output.stderr.write(`Unknown command: ${command}\n\n${usage()}\n`);
  return 1;
}

function runInspect(args: readonly string[], { stdout, stderr }: CliOutput): number {
  const [path, ...rest] = args;
  if (!path || rest.length > 0) {
    stderr.write(`${usage()}\n`);
    return 1;
  }

  let inspection: ExportInspection;
  try {
    inspection = inspectExport(path);
  } catch (error) {
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    stderr.write(`${escapeControlCharacters(error.message)}\n`);
    return 1;
  }

  stdout.write(`${report(inspection)}\n`);
  const { missing, expiring, outside } = inspection;
  return missing.length + expiring.length + outside.length === 0 ? 0 : 2;
}

function report({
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
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages} (including database rows)`,
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases}`,
    `${'Attachments:'.padEnd(VALUE_COLUMN)}${attachments}`,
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
