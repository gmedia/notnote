/** A short visible hint for a field of the database panel, which only has an accessible name. */
export function fieldPlaceholder(label: string): string {
  if (label === 'Existing table new column name') return 'New column name';
  return label.startsWith('Row ') ? label.slice('Row '.length) : label;
}
