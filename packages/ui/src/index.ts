export const spacing = {
  0: '0',
  1: '4px',
  2: '8px',
  3: '12px',
  4: '16px',
  6: '24px',
  8: '32px',
} as const;

export const radii = {
  sm: '4px',
  md: '8px',
  lg: '12px',
  full: '9999px',
} as const;

export const colors = {
  background: 'var(--nn-background)',
  surface: 'var(--nn-surface)',
  border: 'var(--nn-border)',
  text: 'var(--nn-text)',
  textMuted: 'var(--nn-text-muted)',
  accent: 'var(--nn-accent)',
  danger: 'var(--nn-danger)',
} as const;

/**
 * Values from Radix Colors (MIT): white and Slate 1 for the background, Slate 2, 6, 12 and 11
 * for the next four tokens, Blue 11 for the accent, Red 11 for danger.
 */
export const themes = {
  light: {
    background: '#ffffff',
    surface: '#f9f9fb',
    border: '#d9d9e0',
    text: '#1c2024',
    textMuted: '#60646c',
    accent: '#0d74ce',
    danger: '#ce2c31',
  },
  dark: {
    background: '#111113',
    surface: '#18191b',
    border: '#363a3f',
    text: '#edeef0',
    textMuted: '#b0b4ba',
    accent: '#70b8ff',
    danger: '#ff9592',
  },
} as const satisfies Record<'light' | 'dark', Record<ColorToken, string>>;

function themeRule(selector: string, theme: keyof typeof themes): string {
  const variables = (Object.keys(colors) as ColorToken[]).map(
    (token) => `  ${colors[token].slice(4, -1)}: ${themes[theme][token]};`,
  );
  return [`${selector} {`, `  color-scheme: ${theme};`, ...variables, '}'].join('\n');
}

export function themeCss(): string {
  const systemDark = themeRule(":root:not([data-theme='light'])", 'dark');
  return [
    themeRule(':root', 'light'),
    `@media (prefers-color-scheme: dark) {\n${systemDark.replace(/^/gm, '  ')}\n}`,
    `${themeRule(":root[data-theme='dark']", 'dark')}\n`,
  ].join('\n');
}

export const fontSizes = {
  xs: '12px',
  sm: '14px',
  md: '16px',
  lg: '20px',
  xl: '24px',
  xxl: '32px',
} as const;

export type SpacingToken = keyof typeof spacing;
export type ColorToken = keyof typeof colors;
