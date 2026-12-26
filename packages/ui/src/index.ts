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
  grayText: 'var(--nn-gray-text)',
  grayBackground: 'var(--nn-gray-background)',
  brownText: 'var(--nn-brown-text)',
  brownBackground: 'var(--nn-brown-background)',
  orangeText: 'var(--nn-orange-text)',
  orangeBackground: 'var(--nn-orange-background)',
  yellowText: 'var(--nn-yellow-text)',
  yellowBackground: 'var(--nn-yellow-background)',
  greenText: 'var(--nn-green-text)',
  greenBackground: 'var(--nn-green-background)',
  blueText: 'var(--nn-blue-text)',
  blueBackground: 'var(--nn-blue-background)',
  purpleText: 'var(--nn-purple-text)',
  purpleBackground: 'var(--nn-purple-background)',
  pinkText: 'var(--nn-pink-text)',
  pinkBackground: 'var(--nn-pink-background)',
  redText: 'var(--nn-red-text)',
  redBackground: 'var(--nn-red-background)',
} as const;

/**
 * Values from Radix Colors (MIT): white and Slate 1 for the background, Slate 2, 6, 12 and 11
 * for the next four tokens, Blue 11 for the accent, Red 11 for danger. The Notion colors use
 * the scale of the same name: step 11 for text, step 3 for backgrounds.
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
    grayText: '#646464',
    grayBackground: '#f0f0f0',
    brownText: '#815e46',
    brownBackground: '#f6eee7',
    orangeText: '#cc4e00',
    orangeBackground: '#ffefd6',
    yellowText: '#9e6c00',
    yellowBackground: '#fffab8',
    greenText: '#218358',
    greenBackground: '#e6f6eb',
    blueText: '#0d74ce',
    blueBackground: '#e6f4fe',
    purpleText: '#8145b5',
    purpleBackground: '#f7edfe',
    pinkText: '#c2298a',
    pinkBackground: '#fee9f5',
    redText: '#ce2c31',
    redBackground: '#feebec',
  },
  dark: {
    background: '#111113',
    surface: '#18191b',
    border: '#363a3f',
    text: '#edeef0',
    textMuted: '#b0b4ba',
    accent: '#70b8ff',
    danger: '#ff9592',
    grayText: '#b4b4b4',
    grayBackground: '#222222',
    brownText: '#dbb594',
    brownBackground: '#28211d',
    orangeText: '#ffa057',
    orangeBackground: '#331e0b',
    yellowText: '#f5e147',
    yellowBackground: '#2d2305',
    greenText: '#3dd68c',
    greenBackground: '#132d21',
    blueText: '#70b8ff',
    blueBackground: '#0d2847',
    purpleText: '#d19dff',
    purpleBackground: '#301c3b',
    pinkText: '#ff8dcc',
    pinkBackground: '#37172f',
    redText: '#ff9592',
    redBackground: '#3b1219',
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

export interface NotionColorStyle {
  readonly color?: string;
  readonly backgroundColor?: string;
}

const NOTION_COLORS = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;

const NOTION_COLOR_STYLES: ReadonlyMap<string, NotionColorStyle> = new Map(
  NOTION_COLORS.flatMap((name): [string, NotionColorStyle][] => [
    [name, { color: colors[`${name}Text` as const] }],
    [`${name}_background`, { backgroundColor: colors[`${name}Background` as const] }],
  ]),
);

export function notionColorStyle(name: string): NotionColorStyle {
  return NOTION_COLOR_STYLES.get(name) ?? {};
}

export function notionColorCss(): string {
  const rules: string[] = [];
  for (const [name, style] of NOTION_COLOR_STYLES) {
    if (style.color !== undefined) {
      rules.push(`[data-color='${name}'] {\n  color: ${style.color};\n}`);
    } else if (style.backgroundColor !== undefined) {
      rules.push(`[data-color='${name}'] {\n  background-color: ${style.backgroundColor};\n}`);
    }
  }
  return `${rules.join('\n')}\n`;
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
