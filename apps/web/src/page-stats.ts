import { documentStats } from '@notnote/editor';

export interface PageStats {
  readonly words: number;
  readonly readingMinutes: number;
}

/** Counts the words and reading time of a TipTap JSON document. */
export function pageStatsOf(document: unknown): PageStats {
  const stats = documentStats(document);
  return { words: stats.words, readingMinutes: stats.readingMinutes };
}

export function wordCountLabel(words: number): string {
  return `${words} ${words === 1 ? 'word' : 'words'}`;
}

export function readingTimeLabel(minutes: number): string {
  return `${minutes} min read`;
}

export function pageStatsText(stats: PageStats): string {
  return `${wordCountLabel(stats.words)} · ${readingTimeLabel(stats.readingMinutes)}`;
}
