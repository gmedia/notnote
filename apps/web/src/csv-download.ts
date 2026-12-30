const RELEASE_DELAY_MS = 1_000;

export function downloadText(fileName: string, content: string, mediaType: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: `${mediaType};charset=utf-8` }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    // Some browsers read the URL only after the click has returned.
    setTimeout(() => URL.revokeObjectURL(url), RELEASE_DELAY_MS);
  }
}

export function downloadCsv(fileName: string, content: string): void {
  downloadText(fileName, content, 'text/csv');
}
