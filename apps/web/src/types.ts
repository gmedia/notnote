export type PageKind = 'page' | 'database_row';

export interface WorkspaceDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly createdAt: string;
}

export interface PageDto {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly kind: PageKind;
  /** One emoji. Missing and `null` both mean that the page symbol is shown. */
  readonly icon?: string | null;
  /** An http or https address. It is only ever loaded by `<img>`. */
  readonly cover?: string | null;
}

export interface SearchPageDto extends PageDto {
  /** The text around the match. Missing if the title matched. */
  readonly snippet?: string;
}

export interface TrashedPageDto {
  readonly id: string;
  readonly title: string;
  readonly icon: string | null;
  readonly trashedAt: string;
  /** `null` if the user no longer exists; `displayName` is `null` after they left. */
  readonly trashedBy: { readonly userId: string; readonly displayName: string | null } | null;
  readonly parentId: string | null;
  /** The parent is in the trash too, so a restore puts the page at the top level. */
  readonly restoresToRoot: boolean;
}

/** An omitted field stays unchanged; `null` removes the value. */
export interface PageAppearance {
  readonly icon?: string | null;
  readonly cover?: string | null;
}
