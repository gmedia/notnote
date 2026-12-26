#!/usr/bin/env node
import { APP_NAME, NotNoteError } from '@notnote/shared';
import { listAttachments, type ExportedAttachment } from './attachments.js';
import { listBacklinks, type ExportBacklinks, type LinkedPage } from './backlinks.js';
import { listBlocks, type ExportedBlock } from './blocks.js';
import { listBrokenAnchors, type BrokenAnchors } from './broken-anchors.js';
import { listChecksums, type ExportedChecksum } from './checksums.js';
import {
  listCodeBlocks,
  type CodeBlock,
  type ExportCodeBlocks,
  type ExportedCodePage,
} from './code-blocks.js';
import { compareExports, type ExportComparison, type PageChange } from './compare.js';
import {
  compareBlockTypes,
  type BlockTypeComparison,
  type BlockTypePageChange,
} from './compare-block-types.js';
import {
  compareChecksums,
  type AttachmentChange,
  type ChecksumComparison,
} from './compare-checksums.js';
import {
  compareCodeBlocks,
  type CodeBlockPageChange,
  type CodeBlocksComparison,
} from './compare-code-blocks.js';
import {
  compareContent,
  type ContentComparison,
  type ContentPageChange,
} from './compare-content.js';
import {
  compareEquations,
  type EquationComparison,
  type EquationPageChange,
} from './compare-equations.js';
import {
  compareFormatting,
  type FormattingComparison,
  type FormattingPageChange,
} from './compare-formatting.js';
import {
  compareLayouts,
  type DatabaseLayoutChange,
  type LayoutComparison,
  type PropertyChange,
} from './compare-layout.js';
import {
  compareManifests,
  type ManifestChange,
  type ManifestComparison,
} from './compare-manifest.js';
import { compareParents, type ParentChange, type ParentsComparison } from './compare-parents.js';
import { listContent, type ExportedContentPage } from './content.js';
import {
  listDatabases,
  listDataSources,
  listProperties,
  type DatabaseProperties,
  type DatabaseProperty,
  type ExportedDatabase,
  type ExportedDataSource,
  type ExportDataSources,
} from './databases.js';
import { listDuplicateTitles, type DuplicateTitleGroup } from './duplicate-titles.js';
import { listEmbeds, type ExportedEmbed } from './embeds.js';
import { listEquations, type ExportedEquationPage, type ExportEquations } from './equations.js';
import {
  checkFidelity,
  readFidelity,
  type ExportFidelity,
  type FidelityCheck,
} from './fidelity.js';
import {
  FORMATTING_LABELS,
  listFormatting,
  type ExportedFormattingPage,
  type ExportFormatting,
} from './formatting.js';
import { inspectExport, type ExportInspection } from './inspect.js';
import { readManifest, type ExportManifest } from './manifest.js';
import { listPageParents, type PageParent, type PageWithParents } from './page-parents.js';
import { listPageTree, type ExportPageTree, type PageTreeNode } from './page-tree.js';
import { listPages, type ExportedPage } from './pages.js';
import { listPeople, type ExportedPerson } from './people.js';
import {
  countRelationLinks,
  listMissingRelations,
  listRelations,
  type ExportedRelation,
  type ExportMissingRelations,
  type ExportRelations,
  type MissingRelation,
} from './relations.js';
import { listRowPages, type ExportRowPages, type ExportedRowPage } from './row-page-list.js';
import {
  verifyChecksums,
  type ChecksumMismatch,
  type ChecksumVerification,
} from './verify-checksums.js';

const VALUE_COLUMN = 14;
const NOTION_ADDRESS_START = 'https://app.notion.com/p/';
const JSON_FLAG = '--json';
const CHECK_FLAG = '--check';
const OPTION_START = '--';
const CHANGE_LABELS = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;
const CONTENT_LABELS = { text: 'Text', address: 'Address', tick: 'Tick' } as const;

export interface Output {
  write(text: string): unknown;
}

export interface CliOutput {
  readonly stdout: Output;
  readonly stderr: Output;
}

interface ResultFormat<T> {
  readonly toText: (result: T) => string;
  readonly toJson: (result: T) => object;
  readonly toJsonText?: (result: T) => string;
}

interface ExportCommand<T> extends ResultFormat<T> {
  readonly read: (path: string) => T;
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
    '  notnote-import equations <folder>',
    '  notnote-import equations <export.zip>',
    '  notnote-import databases <folder>',
    '  notnote-import databases <export.zip>',
    '  notnote-import data-sources <folder>',
    '  notnote-import data-sources <export.zip>',
    '  notnote-import properties <folder>',
    '  notnote-import properties <export.zip>',
    '  notnote-import relations <folder>',
    '  notnote-import relations <export.zip>',
    '  notnote-import missing-relations <folder>',
    '  notnote-import missing-relations <export.zip>',
    '  notnote-import attachments <folder>',
    '  notnote-import attachments <export.zip>',
    '  notnote-import checksums <folder>',
    '  notnote-import checksums <export.zip>',
    '  notnote-import verify-checksums <folder> <list>',
    '  notnote-import verify-checksums <export.zip> <list>',
    '  notnote-import embeds <folder>',
    '  notnote-import embeds <export.zip>',
    '  notnote-import people <folder>',
    '  notnote-import people <export.zip>',
    '  notnote-import blocks <folder>',
    '  notnote-import blocks <export.zip>',
    '  notnote-import backlinks <folder>',
    '  notnote-import backlinks <export.zip>',
    '  notnote-import row-pages <folder>',
    '  notnote-import row-pages <export.zip>',
    '  notnote-import page-parents <folder>',
    '  notnote-import page-parents <export.zip>',
    '  notnote-import page-tree <folder>',
    '  notnote-import page-tree <export.zip>',
    '  notnote-import duplicate-titles <folder>',
    '  notnote-import duplicate-titles <export.zip>',
    '  notnote-import compare <old> <new>',
    '  notnote-import compare-parents <old> <new>',
    '  notnote-import compare-layout <old> <new>',
    '  notnote-import compare-checksums <old> <new>',
    '  notnote-import compare-manifest <old> <new>',
    '  notnote-import compare-content <old> <new>',
    '  notnote-import compare-formatting <old> <new>',
    '  notnote-import fidelity <folder>',
    '  notnote-import fidelity <export.zip>',
    '  notnote-import manifest <folder>',
    '  notnote-import manifest <export.zip>',
    '  notnote-import content <folder>',
    '  notnote-import content <export.zip>',
    '  notnote-import formatting <folder>',
    '  notnote-import formatting <export.zip>',
    '  notnote-import compare-block-types <old> <new>',
    '  notnote-import compare-equations <old> <new>',
    '  notnote-import broken-anchors <folder>',
    '  notnote-import broken-anchors <export.zip>',
    '  notnote-import code-blocks <folder>',
    '  notnote-import code-blocks <export.zip>',
    '  notnote-import compare-code-blocks <old> <new>',
    '  notnote-import plan   --source notion --workspace <id>',
    '  notnote-import extract --job <id>',
    '  notnote-import verify  --job <id>',
    '',
    'For compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.',
    '',
    'For compare-manifest, <old> and <new> are each a folder, a ZIP file or a .json file saved with manifest --json, and the older one comes first.',
    '',
    'verify-checksums checks an export against a saved checksums list (text from checksums or .json from checksums --json) and exits 0 when every attachment matches and none is unlisted, 2 on a mismatch, and 1 on an error.',
    '',
    `checksums needs ${JSON_FLAG} if the path of a file is - or holds a control character.`,
    '',
    `Add ${JSON_FLAG} to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.`,
    '',
    'Add --check to fidelity to compare the report with the default targets and exit 2 when any target is missed.',
    '',
    'Add --check to compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content and compare-block-types to print the usual report and exit 0 when there are no differences, 2 on differences and 1 on an error.',
    '',
    'compare-content is experimental: its name and output may change.',
    '',
    'content is experimental: its name and output may change.',
    '',
    'Only inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. The other commands follow in Phase 0/1.',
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
  if (command === 'equations') {
    return runEquations(args, output);
  }
  if (command === 'databases') {
    return runDatabases(args, output);
  }
  if (command === 'data-sources') {
    return runDataSources(args, output);
  }
  if (command === 'properties') {
    return runProperties(args, output);
  }
  if (command === 'relations') {
    return runRelations(args, output);
  }
  if (command === 'missing-relations') {
    return runMissingRelations(args, output);
  }
  if (command === 'attachments') {
    return runAttachments(args, output);
  }
  if (command === 'checksums') {
    return runChecksums(args, output);
  }
  if (command === 'verify-checksums') {
    return runVerifyChecksums(args, output);
  }
  if (command === 'embeds') {
    return runEmbeds(args, output);
  }
  if (command === 'people') {
    return runPeople(args, output);
  }
  if (command === 'blocks') {
    return runBlocks(args, output);
  }
  if (command === 'backlinks') {
    return runBacklinks(args, output);
  }
  if (command === 'row-pages') {
    return runRowPages(args, output);
  }
  if (command === 'page-parents') {
    return runPageParents(args, output);
  }
  if (command === 'page-tree') {
    return runPageTree(args, output);
  }
  if (command === 'duplicate-titles') {
    return runDuplicateTitles(args, output);
  }
  if (command === 'compare') {
    return runCompare(args, output);
  }
  if (command === 'compare-parents') {
    return runCompareParents(args, output);
  }
  if (command === 'compare-layout') {
    return runCompareLayout(args, output);
  }
  if (command === 'compare-checksums') {
    return runCompareChecksums(args, output);
  }
  if (command === 'compare-manifest') {
    return runCompareManifest(args, output);
  }
  if (command === 'compare-content') {
    return runCompareContent(args, output);
  }
  if (command === 'compare-formatting') {
    return runCompareFormatting(args, output);
  }
  if (command === 'compare-block-types') {
    return runCompareBlockTypes(args, output);
  }
  if (command === 'compare-equations') {
    return runCompareEquations(args, output);
  }
  if (command === 'broken-anchors') {
    return runBrokenAnchors(args, output);
  }
  if (command === 'code-blocks') {
    return runCodeBlocks(args, output);
  }
  if (command === 'compare-code-blocks') {
    return runCompareCodeBlocks(args, output);
  }
  if (command === 'fidelity') {
    return runFidelity(args, output);
  }
  if (command === 'manifest') {
    return runManifest(args, output);
  }
  if (command === 'content') {
    return runContent(args, output);
  }
  if (command === 'formatting') {
    return runFormatting(args, output);
  }

  output.stderr.write(`Unknown command: ${command}\n\n${usage()}\n`);
  return 1;
}

function runInspect(args: readonly string[], output: CliOutput): number {
  const inspection = printExport(args, output, {
    read: inspectExport,
    toText: inspectionReport,
    toJson: (result) => result,
  });
  if (inspection === undefined) {
    return 1;
  }

  const { missing, expiring, outside } = inspection;
  return missing.length + expiring.length + outside.length === 0 ? 0 : 2;
}

function runPages(args: readonly string[], output: CliOutput): number {
  const pages = printExport(args, output, {
    read: listPages,
    toText: pagesReport,
    toJson: (result) => ({ pages: result }),
  });
  return pages === undefined ? 1 : 0;
}

function runDatabases(args: readonly string[], output: CliOutput): number {
  const databases = printExport(args, output, {
    read: listDatabases,
    toText: databasesReport,
    toJson: (result) => ({ databases: result }),
  });
  return databases === undefined ? 1 : 0;
}

function runDataSources(args: readonly string[], output: CliOutput): number {
  const dataSources = printExport(args, output, {
    read: listDataSources,
    toText: dataSourcesReport,
    toJson: (result) => ({ dataSources: result.dataSources }),
  });
  return dataSources === undefined ? 1 : 0;
}

function runProperties(args: readonly string[], output: CliOutput): number {
  const databases = printExport(args, output, {
    read: listProperties,
    toText: propertiesReport,
    toJson: (result) => ({ databases: result.map(withNullForNoType) }),
  });
  return databases === undefined ? 1 : 0;
}

function runRelations(args: readonly string[], output: CliOutput): number {
  const relations = printExport(args, output, {
    read: listRelations,
    toText: relationsReport,
    toJson: (result) => ({ rowPages: result.rowPages, relations: result.relations }),
  });
  return relations === undefined ? 1 : 0;
}

function runMissingRelations(args: readonly string[], output: CliOutput): number {
  const missing = printExport(args, output, {
    read: listMissingRelations,
    toText: missingRelationsReport,
    toJson: (result) => ({ missingRelations: result.missingRelations }),
  });
  return missing === undefined ? 1 : 0;
}

function runAttachments(args: readonly string[], output: CliOutput): number {
  const attachments = printExport(args, output, {
    read: listAttachments,
    toText: attachmentsReport,
    toJson: (result) => ({ attachments: result }),
  });
  return attachments === undefined ? 1 : 0;
}

function runChecksums(args: readonly string[], output: CliOutput): number {
  const checksums = printExport(args, output, {
    read: (path) => listChecksums(path, { asTextList: !args.includes(JSON_FLAG) }),
    toText: checksumsReport,
    toJson: (result) => ({ checksums: result }),
  });
  return checksums === undefined ? 1 : 0;
}

function runVerifyChecksums(args: readonly string[], output: CliOutput): number {
  const [exportPath, listPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!exportPath || !listPath || rest.length > 0 || isOption(exportPath) || isOption(listPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const result = printResult(args, output, () => verifyChecksums(exportPath, listPath), {
    toText: checksumVerificationReport,
    toJson: ({ matched, listed, mismatches }) => ({ matched, listed, mismatches }),
  });
  return result === undefined ? 1 : result.mismatches.length === 0 ? 0 : 2;
}

function runEmbeds(args: readonly string[], output: CliOutput): number {
  const embeds = printExport(args, output, {
    read: listEmbeds,
    toText: embedsReport,
    toJson: (result) => ({ embeds: result }),
  });
  return embeds === undefined ? 1 : 0;
}

function runPeople(args: readonly string[], output: CliOutput): number {
  const people = printExport(args, output, {
    read: listPeople,
    toText: peopleReport,
    toJson: (result) => ({ people: result }),
  });
  return people === undefined ? 1 : 0;
}

function runBlocks(args: readonly string[], output: CliOutput): number {
  const blocks = printExport(args, output, {
    read: listBlocks,
    toText: blocksReport,
    toJson: (result) => ({ blocks: result }),
  });
  return blocks === undefined ? 1 : 0;
}

function runBacklinks(args: readonly string[], output: CliOutput): number {
  const backlinks = printExport(args, output, {
    read: listBacklinks,
    toText: backlinksReport,
    toJson: (result) => result,
  });
  return backlinks === undefined ? 1 : 0;
}

function runRowPages(args: readonly string[], output: CliOutput): number {
  const rowPages = printExport(args, output, {
    read: listRowPages,
    toText: rowPagesReport,
    toJson: (result) => ({ rowPages: result.rowPages }),
  });
  return rowPages === undefined ? 1 : 0;
}

function runPageParents(args: readonly string[], output: CliOutput): number {
  const pages = printExport(args, output, {
    read: listPageParents,
    toText: pageParentsReport,
    toJson: (result) => ({ pages: result }),
  });
  return pages === undefined ? 1 : 0;
}

function runPageTree(args: readonly string[], output: CliOutput): number {
  const tree = printExport(args, output, {
    read: listPageTree,
    toText: pageTreeReport,
    toJson: (result) => ({ tree: result.tree }),
  });
  return tree === undefined ? 1 : 0;
}

function runDuplicateTitles(args: readonly string[], output: CliOutput): number {
  const groups = printExport(args, output, {
    read: listDuplicateTitles,
    toText: duplicateTitlesReport,
    toJson: (result) => ({ duplicateTitles: result }),
  });
  return groups === undefined ? 1 : 0;
}

function runCompare(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareExports(oldPath, newPath), {
    toText: comparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (args.includes(CHECK_FLAG) && comparison.pages.length > 0) {
    return 2;
  }
  return 0;
}

function runCompareParents(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareParents(oldPath, newPath), {
    toText: parentComparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (args.includes(CHECK_FLAG) && comparison.pages.length > 0) {
    return 2;
  }
  return 0;
}

function runCompareLayout(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareLayouts(oldPath, newPath), {
    toText: layoutComparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (args.includes(CHECK_FLAG) && comparison.databases.length > 0) {
    return 2;
  }
  return 0;
}

function runCompareChecksums(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareChecksums(oldPath, newPath), {
    toText: checksumComparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (args.includes(CHECK_FLAG) && comparison.attachments.length > 0) {
    return 2;
  }
  return 0;
}

function runCompareManifest(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareManifests(oldPath, newPath), {
    toText: manifestComparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (
    args.includes(CHECK_FLAG) &&
    (comparison.pages.length > 0 || comparison.databases.length > 0)
  ) {
    return 2;
  }
  return 0;
}

function runCompareContent(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareContent(oldPath, newPath), {
    toText: contentComparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (args.includes(CHECK_FLAG) && comparison.pages.length > 0) {
    return 2;
  }
  return 0;
}

function runCompareBlockTypes(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareBlockTypes(oldPath, newPath), {
    toText: blockTypeComparisonReport,
    toJson: (result) => result,
  });
  if (comparison === undefined) {
    return 1;
  }
  if (args.includes(CHECK_FLAG) && comparison.pages.length > 0) {
    return 2;
  }
  return 0;
}

function runCompareFormatting(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareFormatting(oldPath, newPath), {
    toText: formattingComparisonReport,
    toJson: (result) => result,
  });
  return comparison === undefined ? 1 : 0;
}

function runCompareEquations(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const comparison = printResult(args, output, () => compareEquations(oldPath, newPath), {
    toText: equationComparisonReport,
    toJson: (result) => result,
    toJsonText: equationJsonReport,
  });
  return comparison === undefined ? 1 : 0;
}

function isOption(arg: string): boolean {
  return arg.startsWith(OPTION_START);
}

function runBrokenAnchors(args: readonly string[], output: CliOutput): number {
  const [path, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!path || rest.length > 0 || isOption(path)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const result = printResult(args, output, () => listBrokenAnchors(path), {
    toText: brokenAnchorsReport,
    toJson: ({ pages, links, broken }) => ({
      pages,
      links,
      broken: broken.map(({ page, target, fragment }) => ({ page, target, fragment })),
    }),
  });
  return result === undefined ? 1 : 0;
}

function brokenAnchorsReport({ broken, pages, links }: BrokenAnchors): string {
  const lines = broken
    .map(({ page, target, fragment }) => `Broken anchor: ${page} -> ${target} #${fragment}`)
    .map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages}`,
    `${'Links:'.padEnd(VALUE_COLUMN)}${links}`,
    `${'Broken:'.padEnd(VALUE_COLUMN)}${broken.length}`,
  );
  return lines.join('\n');
}

function runCodeBlocks(args: readonly string[], output: CliOutput): number {
  const [path, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!path || rest.length > 0 || isOption(path)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const result = printResult(args, output, () => listCodeBlocks(path), {
    toText: codeBlocksReport,
    toJson: (result) => result,
  });
  return result === undefined ? 1 : 0;
}

function runCompareCodeBlocks(args: readonly string[], output: CliOutput): number {
  const [oldPath, newPath, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!oldPath || !newPath || rest.length > 0 || isOption(oldPath) || isOption(newPath)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const result = printResult(args, output, () => compareCodeBlocks(oldPath, newPath), {
    toText: codeBlocksComparisonReport,
    toJson: (result) => result,
  });
  return result === undefined ? 1 : 0;
}

function codeBlockLabel(block: CodeBlock): string {
  return `${block.language ?? 'unknown'}: ${block.text ?? ''}`;
}

function codeBlocksReport({ pages, pagesRead }: ExportCodeBlocks): string {
  const lines = pages.flatMap(codeBlocksPageLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const blocks = pages.reduce((total, page) => total + page.blocks.length, 0);
  lines.push(
    `${'Blocks:'.padEnd(VALUE_COLUMN)}${blocks}`,
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages.length} of ${pagesRead}`,
  );
  return lines.join('\n');
}

function codeBlocksPageLines(page: ExportedCodePage): string[] {
  return [pageLine(page), ...page.blocks.map((block) => `  ${codeBlockLabel(block)}`)];
}

function codeBlocksComparisonReport({ pages, unchanged }: CodeBlocksComparison): string {
  const lines = pages.flatMap(codeBlockChangeLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: CodeBlockPageChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function codeBlockChangeLines(page: CodeBlockPageChange): string[] {
  const lines = [
    `${CHANGE_LABELS[page.change]}: ${page.title} -> ${NOTION_ADDRESS_START}${page.id}`,
  ];
  if (page.change === 'added') {
    for (const block of page.blocks) {
      lines.push(`  + ${codeBlockLabel(block)}`);
    }
    return lines;
  }
  if (page.change === 'removed') {
    for (const block of page.previousBlocks) {
      lines.push(`  - ${codeBlockLabel(block)}`);
    }
    return lines;
  }
  const count = Math.max(page.previousBlocks.length, page.blocks.length);
  for (let i = 0; i < count; i += 1) {
    const previous = page.previousBlocks[i];
    const next = page.blocks[i];
    if (
      previous !== undefined &&
      next !== undefined &&
      previous.id === next.id &&
      previous.language === next.language &&
      previous.text === next.text
    ) {
      continue;
    }
    if (previous !== undefined) {
      lines.push(`  - ${codeBlockLabel(previous)}`);
    }
    if (next !== undefined) {
      lines.push(`  + ${codeBlockLabel(next)}`);
    }
  }
  return lines;
}

function runFidelity(args: readonly string[], output: CliOutput): number {
  if (!args.includes(CHECK_FLAG)) {
    const fidelity = printExport(args, output, {
      read: readFidelity,
      toText: fidelityReport,
      toJson: fidelityJson,
    });
    return fidelity === undefined ? 1 : 0;
  }

  const [path, ...rest] = args.filter((arg) => arg !== JSON_FLAG && arg !== CHECK_FLAG);
  if (!path || rest.length > 0 || isOption(path)) {
    output.stderr.write(`${usage()}\n`);
    return 1;
  }

  const checked = printResult(
    args,
    output,
    () => {
      const fidelity = readFidelity(path);
      return { fidelity, check: checkFidelity(fidelity) };
    },
    {
      toText: ({ fidelity, check }) => fidelityCheckReport(fidelity, check),
      toJson: ({ fidelity, check }) => ({
        ...fidelityJson(fidelity),
        targets: check,
      }),
    },
  );
  if (checked === undefined) {
    return 1;
  }

  return Object.values(checked.check).every(({ passed }) => passed) ? 0 : 2;
}

function fidelityJson(result: ExportFidelity): object {
  return {
    pages: result.pages,
    sitemap: result.sitemap,
    blocks: result.blocks,
    links: result.links,
    relations: result.relations,
    files: result.files,
    unsupported: result.unsupported,
  };
}

function runManifest(args: readonly string[], output: CliOutput): number {
  const manifest = printExport(args, output, {
    read: readManifest,
    toText: manifestReport,
    toJson: (result) => result,
  });
  return manifest === undefined ? 1 : 0;
}

function runContent(args: readonly string[], output: CliOutput): number {
  const pages = printExport(args, output, {
    read: listContent,
    toText: contentReport,
    toJson: (result) => ({ pages: result }),
  });
  return pages === undefined ? 1 : 0;
}

function runFormatting(args: readonly string[], output: CliOutput): number {
  const result = printExport(args, output, {
    read: listFormatting,
    toText: formattingReport,
    toJson: ({ pages }) => ({ pages }),
  });
  return result === undefined ? 1 : 0;
}

function runEquations(args: readonly string[], output: CliOutput): number {
  const result = printExport(args, output, {
    read: listEquations,
    toText: equationsReport,
    toJson: ({ pages }) => ({ pages }),
  });
  return result === undefined ? 1 : 0;
}

function printExport<T>(
  args: readonly string[],
  output: CliOutput,
  { read, ...format }: ExportCommand<T>,
): T | undefined {
  const [path, ...rest] = args.filter((arg) => arg !== JSON_FLAG);
  if (!path || rest.length > 0) {
    output.stderr.write(`${usage()}\n`);
    return undefined;
  }
  return printResult(args, output, () => read(path), format);
}

function printResult<T>(
  args: readonly string[],
  { stdout, stderr }: CliOutput,
  read: () => T,
  { toText, toJson, toJsonText }: ResultFormat<T>,
): T | undefined {
  let result: T;
  try {
    result = read();
  } catch (error) {
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    stderr.write(`${escapeControlCharacters(error.message)}\n`);
    return undefined;
  }

  const report = args.includes(JSON_FLAG)
    ? toJsonText === undefined
      ? jsonReport(toJson(result))
      : toJsonText(result)
    : toText(result);
  if (report !== '') {
    stdout.write(`${report}\n`);
  }
  return result;
}

function jsonReport(value: object): string {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f]/g, escapeCharacter);
}

function withNullForNoType({ title, id, properties }: DatabaseProperties) {
  return {
    title,
    id,
    properties: properties.map(({ name, type }) => ({ name, type: type ?? null })),
  };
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

function contentReport(pages: readonly ExportedContentPage[]): string {
  const lines = pages.flatMap(contentPageLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const pieces = pages.reduce((total, { content }) => total + content.length, 0);
  lines.push(`${'Pieces:'.padEnd(VALUE_COLUMN)}${pieces}`, pagesTotal(pages.length));
  return lines.join('\n');
}

function contentPageLines(page: ExportedContentPage): string[] {
  return [
    pageLine(page),
    ...page.content.map(([kind, value]) => `  ${CONTENT_LABELS[kind]}: ${value}`),
  ];
}

function formattingReport({ pages, pagesRead }: ExportFormatting): string {
  const lines = pages.flatMap(formattingPageLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Formatting:'.padEnd(VALUE_COLUMN)}${formattingTotal(pages)}`,
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages.length} of ${pagesRead}`,
  );
  return lines.join('\n');
}

function formattingPageLines(page: ExportedFormattingPage): string[] {
  const { formatting } = page;
  return [
    pageLine(page),
    ...FORMATTING_LABELS.filter(([key]) => formatting[key] > 0).map(
      ([key, label]) => `  ${label}: ${formatting[key]}`,
    ),
    ...formatting.colors.map(({ name, count }) => `  Color ${name}: ${count}`),
  ];
}

function formattingTotal(pages: readonly ExportedFormattingPage[]): number {
  return pages.reduce(
    (total, { formatting }) =>
      total +
      formatting.bold +
      formatting.italic +
      formatting.strikethrough +
      formatting.underline +
      formatting.code +
      formatting.colors.reduce((sum, { count }) => sum + count, 0),
    0,
  );
}

function equationsReport({ pages, pagesRead }: ExportEquations): string {
  const lines = pages.flatMap(equationsPageLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const all = pages.flatMap(({ equations }) => equations);
  const block = all.filter(({ kind }) => kind === 'block').length;
  lines.push(
    `${'Equations:'.padEnd(VALUE_COLUMN)}${all.length} (block: ${block}, inline: ${all.length - block})`,
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages.length} of ${pagesRead}`,
  );
  return lines.join('\n');
}

function equationsPageLines({ equations, ...page }: ExportedEquationPage): string[] {
  return [
    pageLine(page),
    ...equations.map(
      ({ kind, latex }) => `  ${kind === 'block' ? 'Block' : 'Inline'} equation: ${latex}`,
    ),
  ];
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

function dataSourcesReport({ databases, dataSources }: ExportDataSources): string {
  const lines = dataSources.map(dataSourceLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases}`,
    `${'Data sources:'.padEnd(VALUE_COLUMN)}${dataSources.length}`,
  );
  return lines.join('\n');
}

function dataSourceLine({ database, title, id, rows }: ExportedDataSource): string {
  const name = title === '' ? '' : `${title} `;
  return `Data source: ${database.title} ${database.id} -> ${name}${id} (rows: ${rows})`;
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

function relationsReport({ databases, rowPages, relations }: ExportRelations): string {
  const lines = relations.flatMap(relationLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(...relationsTotalsLines({ databases, rowPages, relations }));
  return lines.join('\n');
}

function relationsTotalsLines({ databases, rowPages, relations }: ExportRelations): string[] {
  const { total, missing } = countRelationLinks(relations);
  return [
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases}`,
    `${'Row pages:'.padEnd(VALUE_COLUMN)}${rowPages}`,
    `${'Relations:'.padEnd(VALUE_COLUMN)}${relations.length}`,
    `${'Links:'.padEnd(VALUE_COLUMN)}${total}, ${missing} not in this export`,
  ];
}

function missingRelationsReport(result: ExportMissingRelations): string {
  const lines = result.missingRelations.flatMap(missingRelationLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(...relationsTotalsLines(result));
  return lines.join('\n');
}

function missingRelationLines({ title, id, property, targets }: MissingRelation): string[] {
  const start = `Missing relation: ${title} ${id} -> ${property} -> `;
  return targets.map(
    ({ id: targetId, links }) => `${start}${NOTION_ADDRESS_START}${targetId} (links: ${links})`,
  );
}

function relationLines(relation: ExportedRelation): string[] {
  const { title, id, property, targets, unknownDatabase, notInExport } = relation;
  const start = `Relation: ${title} ${id} -> ${property} -> `;
  const results: [string, number][] = [
    ...targets.map((target): [string, number] => [`${target.title} ${target.id}`, target.links]),
    ['unknown database', unknownDatabase],
    ['not in this export', notInExport],
  ];
  const lines = results
    .filter(([, links]) => links > 0)
    .map(([target, links]) => `${start}${target} (links: ${links})`);
  return lines.length > 0 ? lines : [`${start}no links`];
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

function checksumsReport(checksums: readonly ExportedChecksum[]): string {
  return checksums.map(checksumLine).join('\n');
}

function checksumLine({ path, sha256 }: ExportedChecksum): string {
  const start = path.includes('\\') ? '\\' : '';
  return `${start}${sha256}  ${path.replaceAll('\\', '\\\\')}`;
}

function checksumVerificationReport({ matched, mismatches }: ChecksumVerification): string {
  const lines = mismatches.map(checksumMismatchLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (problem: ChecksumMismatch['problem']) =>
    mismatches.filter((item) => item.problem === problem).length;
  lines.push(
    `${'Matched:'.padEnd(VALUE_COLUMN)}${matched}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Missing:'.padEnd(VALUE_COLUMN)}${total('missing')}`,
    `${'Unlisted:'.padEnd(VALUE_COLUMN)}${total('unlisted')}`,
  );
  return lines.join('\n');
}

function checksumMismatchLine({ problem, path, expected, actual }: ChecksumMismatch): string {
  if (problem === 'changed') {
    return `Changed: ${path} (expected: ${expected}, actual: ${actual})`;
  }
  if (problem === 'missing') {
    return `Missing: ${path} (expected: ${expected})`;
  }
  return `Unlisted: ${path} (actual: ${actual})`;
}

function embedsReport(embeds: readonly ExportedEmbed[]): string {
  const lines = embeds.map(embedLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = embeds.reduce((sum, { count }) => sum + count, 0);
  const websites = new Set(embeds.map(({ host }) => host)).size;
  lines.push(
    `${'Embeds:'.padEnd(VALUE_COLUMN)}${total}`,
    `${'Websites:'.padEnd(VALUE_COLUMN)}${websites}`,
  );
  return lines.join('\n');
}

function embedLine({ host, title, id, count }: ExportedEmbed): string {
  return `Embed: ${host} -> ${title} -> ${NOTION_ADDRESS_START}${id} (embeds: ${count})`;
}

function peopleReport(people: readonly ExportedPerson[]): string {
  const lines = people.map(personLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(`${'People:'.padEnd(VALUE_COLUMN)}${people.length}`);
  return lines.join('\n');
}

function personLine({ name, pages }: ExportedPerson): string {
  return `Person: ${name} (pages: ${pages})`;
}

function blocksReport(blocks: readonly ExportedBlock[]): string {
  const lines = blocks.map(blockLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = blocks.reduce((sum, { count }) => sum + count, 0);
  const kinds = new Set(blocks.map(({ type }) => type)).size;
  lines.push(
    `${'Blocks:'.padEnd(VALUE_COLUMN)}${total} (text, lists and media not counted)`,
    `${'Kinds:'.padEnd(VALUE_COLUMN)}${kinds}`,
  );
  return lines.join('\n');
}

function blockLine({ type, title, id, count }: ExportedBlock): string {
  return `Block: ${type} -> ${title} -> ${NOTION_ADDRESS_START}${id} (blocks: ${count})`;
}

function backlinksReport({ backlinks, notLinked }: ExportBacklinks): string {
  const lines = backlinks.map(linkedPageLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Linked:'.padEnd(VALUE_COLUMN)}${backlinks.length}`,
    `${'Not linked:'.padEnd(VALUE_COLUMN)}${notLinked}`,
  );
  return lines.join('\n');
}

function linkedPageLine({ title, id, pages }: LinkedPage): string {
  return `Linked: ${title} -> ${NOTION_ADDRESS_START}${id} (pages: ${pages})`;
}

function rowPagesReport({ databases, rowPages }: ExportRowPages): string {
  const lines = rowPages.flatMap(rowPageLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases}`,
    `${'Row pages:'.padEnd(VALUE_COLUMN)}${rowPages.length}`,
  );
  return lines.join('\n');
}

function rowPageLines({ title, id, databases }: ExportedRowPage): string[] {
  return databases.map(
    ({ title: databaseTitle, id: databaseId }) =>
      `Row: ${title} -> ${NOTION_ADDRESS_START}${id} (database: ${databaseTitle} ${databaseId})`,
  );
}

function pageParentsReport(pages: readonly PageWithParents[]): string {
  const lines = pages.flatMap(pageParentLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(pagesTotal(pages.length));
  return lines.join('\n');
}

function pageParentLines({ title, id, parents }: PageWithParents): string[] {
  return parents.map(
    (parent) => `Page: ${title} -> ${NOTION_ADDRESS_START}${id} (parent: ${parentText(parent)})`,
  );
}

function parentText(parent: PageParent): string {
  if (parent.kind === 'workspace') {
    return 'workspace';
  }
  if (parent.kind === 'unknown') {
    return `unknown ${parent.folder}`;
  }
  return `${parent.kind} ${parent.title} ${parent.id}`;
}

function pageTreeReport({ tree, pages }: ExportPageTree): string {
  const lines = tree.flatMap((node) => pageTreeLines(node)).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(pagesTotal(pages));
  return lines.join('\n');
}

function pageTreeLines(node: PageTreeNode, depth = 0): string[] {
  const indent = '  '.repeat(depth);
  return [
    `${indent}${pageTreeNodeLine(node)}`,
    ...node.children.flatMap((child) => pageTreeLines(child, depth + 1)),
  ];
}

function duplicateTitlesReport(groups: readonly DuplicateTitleGroup[]): string {
  const lines = groups.flatMap(duplicateTitleLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const pages = groups.reduce((total, group) => total + group.pages.length, 0);
  lines.push(`Duplicate titles: ${groups.length}`, pagesTotal(pages));
  return lines.join('\n');
}

function duplicateTitleLines({ title, pages }: DuplicateTitleGroup): string[] {
  return [
    `Duplicate: ${title} (pages: ${pages.length})`,
    ...pages.map(({ id, folder }) => pageLine({ title, id, folder })),
  ];
}

function pageTreeNodeLine(node: PageTreeNode): string {
  if (node.kind === 'unknown') {
    return `Unknown: ${node.folder}`;
  }
  const label = node.kind === 'page' ? 'Page' : 'Database';
  return `${label}: ${node.title} -> ${NOTION_ADDRESS_START}${node.id}`;
}

function fidelityReport({
  pages,
  sitemap,
  blocks,
  links,
  relations,
  files,
  unsupported,
  unsupportedBlocks,
}: ExportFidelity): string {
  const lines = unsupportedBlocks.map(
    ({ type, blocks: count }) => `Unsupported: ${type} (blocks: ${count})`,
  );
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages}`,
    `${'Sitemap:'.padEnd(VALUE_COLUMN)}${sitemap.total}, ${sitemap.exported} exported, ${sitemap.missing} missing`,
    `${'Blocks:'.padEnd(VALUE_COLUMN)}${blocks.total}`,
    `${'Native:'.padEnd(VALUE_COLUMN)}${blocks.native} (${percent(blocks.nativeCoverage)})`,
    `${'Placeholders:'.padEnd(VALUE_COLUMN)}${blocks.placeholders} (${percent(blocks.placeholderRate)})`,
    `${'Links:'.padEnd(VALUE_COLUMN)}${links.local}, ${links.resolved} resolved, ${links.missing} missing`,
    `${'Expiring:'.padEnd(VALUE_COLUMN)}${links.expiring}`,
    `${'Outside:'.padEnd(VALUE_COLUMN)}${links.outside}`,
    `${'Relations:'.padEnd(VALUE_COLUMN)}${relations.total}, ${relations.resolved} resolved, ${relations.missing} missing`,
    `${'Files:'.padEnd(VALUE_COLUMN)}${files.total}, ${files.retrieved} retrieved, ${files.missing} missing, ${files.expiring} expiring`,
    `${'Unsupported:'.padEnd(VALUE_COLUMN)}${unsupported.length}`,
  );
  return lines.join('\n');
}

function fidelityCheckReport(fidelity: ExportFidelity, check: FidelityCheck): string {
  const report = fidelityReport(fidelity);
  const missed = missedLines(check);
  return missed.length === 0 ? report : [report, ...missed].join('\n');
}

function missedLines(check: FidelityCheck): string[] {
  const lines: string[] = [];
  const {
    pageCoverage,
    nativeBlockCoverage,
    placeholderRate: placeholder,
    linkResolution,
    relationIntegrity,
    fileRetrieval,
  } = check;
  if (!pageCoverage.passed) {
    lines.push(
      `Missed: pageCoverage ${percent(pageCoverage.actual)} < ${percent(pageCoverage.target)}`,
    );
  }
  if (!nativeBlockCoverage.passed) {
    lines.push(
      `Missed: nativeBlockCoverage ${percent(nativeBlockCoverage.actual)} < ${percent(nativeBlockCoverage.target)}`,
    );
  }
  if (!placeholder.passed) {
    lines.push(
      `Missed: placeholderRate ${percent(placeholder.actual)} > ${percent(placeholder.target)}`,
    );
  }
  if (!linkResolution.passed) {
    lines.push(
      `Missed: linkResolution ${percent(linkResolution.actual)} < ${percent(linkResolution.target)}`,
    );
  }
  if (!relationIntegrity.passed) {
    lines.push(
      `Missed: relationIntegrity ${percent(relationIntegrity.actual)} < ${percent(relationIntegrity.target)}`,
    );
  }
  if (!fileRetrieval.passed) {
    lines.push(
      `Missed: fileRetrieval ${percent(fileRetrieval.actual)} < ${percent(fileRetrieval.target)}`,
    );
  }
  return lines;
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function manifestReport({ pages, databases }: ExportManifest): string {
  const lines = [
    ...pages.map(({ title, id, sha256 }) => manifestPageLine(title, id, sha256)),
    ...databases.map(({ title, id, sha256 }) => manifestDatabaseLine(title, id, sha256)),
  ].map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Pages:'.padEnd(VALUE_COLUMN)}${pages.length}`,
    `${'Databases:'.padEnd(VALUE_COLUMN)}${databases.length}`,
  );
  return lines.join('\n');
}

function manifestPageLine(title: string, id: string, sha256: string): string {
  return `Page: ${title} -> ${NOTION_ADDRESS_START}${id} (sha256: ${sha256})`;
}

function manifestDatabaseLine(title: string, id: string, sha256: string): string {
  return `Database: ${title} -> ${NOTION_ADDRESS_START}${id} (sha256: ${sha256})`;
}

function comparisonReport({ pages, unchanged }: ExportComparison): string {
  const lines = pages.map(changeLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: PageChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function changeLine({ change, title, previousTitle, id }: PageChange): string {
  const was = previousTitle === null ? '' : ` (was: ${previousTitle})`;
  return `${CHANGE_LABELS[change]}: ${title} -> ${NOTION_ADDRESS_START}${id}${was}`;
}

function contentComparisonReport({ pages, unchanged }: ContentComparison): string {
  const lines = pages.flatMap(contentChangeLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: ContentPageChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function contentChangeLines(page: ContentPageChange): string[] {
  const lines = [changeLine(page)];
  for (const [kind, value] of page.content.added) {
    lines.push(`  ${CONTENT_LABELS[kind]} added: ${value}`);
  }
  for (const [kind, value] of page.content.removed) {
    lines.push(`  ${CONTENT_LABELS[kind]} removed: ${value}`);
  }
  if (page.content.reordered) {
    lines.push('  Content reordered');
  }
  return lines;
}

function formattingComparisonReport({ pages, unchanged }: FormattingComparison): string {
  const lines = pages.flatMap(formattingChangeLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: FormattingPageChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function formattingChangeLines(page: FormattingPageChange): string[] {
  const lines = [changeLine(page)];
  for (const { name, previous, current } of page.formatting.marks) {
    lines.push(`  ${formattingLabel(name)}: ${previous} -> ${current}`);
  }
  for (const { name, previous, current } of page.formatting.colors) {
    lines.push(`  Color ${name}: ${previous} -> ${current}`);
  }
  return lines;
}

function formattingLabel(name: string): string {
  const label = FORMATTING_LABELS.find(([key]) => key === name);
  return label === undefined ? name : label[1];
}

function blockTypeComparisonReport({ pages, unchanged }: BlockTypeComparison): string {
  const lines = pages.map(blockTypeChangeLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: BlockTypePageChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function blockTypeChangeLine({
  change,
  title,
  id,
  previousBlocks,
  blocks,
}: BlockTypePageChange): string {
  const start = `${CHANGE_LABELS[change]}: ${title} -> ${NOTION_ADDRESS_START}${id}`;
  if (change === 'added') {
    return `${start} (blocks: ${blockTypeList(blocks)})`;
  }
  if (change === 'removed') {
    return `${start} (was: ${blockTypeList(previousBlocks)})`;
  }
  return `${start} (was: ${blockTypeList(previousBlocks)}, now: ${blockTypeList(blocks)})`;
}

function blockTypeList(types: BlockTypePageChange['blocks']): string {
  return types.length === 0 ? 'none' : types.join(', ');
}

function equationComparisonReport({ pages, unchanged }: EquationComparison): string {
  const lines = pages.flatMap(equationChangeLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: EquationPageChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function equationJsonReport(value: EquationComparison): string {
  return JSON.stringify(value, null, 2).replace(
    /\\(?:["\\/bfnrt]|u[0-9a-f]{4})|[\u007f-\u009f]/g,
    (token) => {
      if (token === '\\n') return '\\u000a';
      if (token === '\\r') return '\\u000d';
      if (token === '\\t') return '\\u0009';
      return token.startsWith('\\') ? token : escapeCharacter(token);
    },
  );
}

function equationChangeLines({
  change,
  title,
  id,
  added,
  removed,
  reordered,
}: EquationPageChange): string[] {
  const lines = [`${CHANGE_LABELS[change]}: ${title} -> ${NOTION_ADDRESS_START}${id}`];
  for (const { kind, latex } of added) {
    lines.push(`  ${kind === 'block' ? 'Block' : 'Inline'} equation added: ${latex}`);
  }
  for (const { kind, latex } of removed) {
    lines.push(`  ${kind === 'block' ? 'Block' : 'Inline'} equation removed: ${latex}`);
  }
  if (reordered) {
    lines.push('  Equations reordered');
  }
  return lines;
}

function parentComparisonReport({ pages, unchanged }: ParentsComparison): string {
  const lines = pages.map(parentChangeLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: ParentChange['change']) =>
    pages.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function parentChangeLine({ change, title, id, parents, previousParents }: ParentChange): string {
  const start = `${CHANGE_LABELS[change]}: ${title} -> ${NOTION_ADDRESS_START}${id}`;
  if (change === 'added') {
    return `${start} (parents: ${parentList(parents)})`;
  }
  if (change === 'removed') {
    return `${start} (was: ${parentList(previousParents)})`;
  }
  return `${start} (was: ${parentList(previousParents)}, now: ${parentList(parents)})`;
}

function parentList(parents: readonly PageParent[]): string {
  return parents.map(parentText).join('; ');
}

function layoutComparisonReport({ databases, unchanged }: LayoutComparison): string {
  const lines = databases.flatMap(layoutChangeLines).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: DatabaseLayoutChange['change']) =>
    databases.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function layoutChangeLines(database: DatabaseLayoutChange): string[] {
  const lines = [layoutChangeLine(database)];
  if (database.change !== 'changed') {
    return lines;
  }
  lines.push(...database.properties.map((property) => propertyChangeLine(database, property)));
  if (database.reordered) {
    lines.push(`Properties reordered: ${database.title} ${database.id}`);
  }
  return lines;
}

function layoutChangeLine({ change, title, previousTitle, id }: DatabaseLayoutChange): string {
  const was = previousTitle === null ? '' : ` (was: ${previousTitle})`;
  return `${CHANGE_LABELS[change]}: ${title} -> ${NOTION_ADDRESS_START}${id}${was}`;
}

function propertyChangeLine(
  { title, id }: DatabaseLayoutChange,
  { change, name, inferredType, previousInferredType }: PropertyChange,
): string {
  const start = `Property ${change}: ${title} ${id} -> ${name}`;
  if (change === 'added') {
    return inferredType === null ? start : `${start} (inferred type: ${inferredType})`;
  }
  if (change === 'removed') {
    return previousInferredType === null
      ? start
      : `${start} (was inferred type: ${previousInferredType})`;
  }
  return `${start} (was inferred type: ${inferredTypeText(previousInferredType)}, now: ${inferredTypeText(inferredType)})`;
}

function inferredTypeText(type: string | null): string {
  return type ?? 'no type';
}

function checksumComparisonReport({ attachments, unchanged }: ChecksumComparison): string {
  const lines = attachments.map(checksumChangeLine).map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = (wanted: AttachmentChange['change']) =>
    attachments.filter(({ change }) => change === wanted).length;
  lines.push(
    `${'Added:'.padEnd(VALUE_COLUMN)}${total('added')}`,
    `${'Removed:'.padEnd(VALUE_COLUMN)}${total('removed')}`,
    `${'Changed:'.padEnd(VALUE_COLUMN)}${total('changed')}`,
    `${'Unchanged:'.padEnd(VALUE_COLUMN)}${unchanged}`,
  );
  return lines.join('\n');
}

function checksumChangeLine({ change, path, previousSha256, sha256 }: AttachmentChange): string {
  if (change === 'added') {
    return `Added: ${path} (sha256: ${sha256})`;
  }
  if (change === 'removed') {
    return `Removed: ${path} (was: ${previousSha256})`;
  }
  return `Changed: ${path} (was: ${previousSha256}, now: ${sha256})`;
}

function manifestComparisonReport({ pages, databases, unchanged }: ManifestComparison): string {
  const lines = [
    ...pages.map((page) => manifestChangeLine('Page', page)),
    ...databases.map((database) => manifestChangeLine('Database', database)),
  ].map(escapeControlCharacters);
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(
    `${'Pages:'.padEnd(VALUE_COLUMN)}${manifestChangeTotals(pages, unchanged.pages)}`,
    `${'Databases:'.padEnd(VALUE_COLUMN)}${manifestChangeTotals(databases, unchanged.databases)}`,
  );
  return lines.join('\n');
}

function manifestChangeLine(
  kind: 'Page' | 'Database',
  { change, title, previousTitle, id }: ManifestChange,
): string {
  const was = previousTitle === null ? '' : ` (was: ${previousTitle})`;
  return `${kind} ${change}: ${title} -> ${NOTION_ADDRESS_START}${id}${was}`;
}

function manifestChangeTotals(changes: readonly ManifestChange[], unchanged: number): string {
  const total = (wanted: ManifestChange['change']) =>
    changes.filter(({ change }) => change === wanted).length;
  return `${total('added')} added, ${total('removed')} removed, ${total('changed')} changed, ${unchanged} unchanged`;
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
  return text.replace(/\p{Cc}/gu, escapeCharacter);
}

function escapeCharacter(character: string): string {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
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
