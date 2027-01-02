export type BlockType = 'text' | 'h1' | 'h2' | 'bullet' | 'number' | 'todo' | 'quote' | 'divider';

export type Block = {
  id: string;
  type: BlockType;
  text: string;
  checked?: boolean;
  indent?: number;
};

export type Note = {
  id: string;
  parentId: string | null;
  title: string;
  conflictOf?: string;
  icon: string;
  cover: string;
  blocks: Block[];
  favorite: boolean;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
  order: number;
};

export type Snapshot = {
  notes: Record<string, Note>;
  selectedId: string | null;
  expanded: string[];
};

export type NotePatch = Partial<Pick<Note, 'title' | 'icon' | 'cover' | 'blocks' | 'favorite'>>;

export type SaveStatus = 'saved' | 'saving' | 'error';

export type Store = {
  /** Immutable snapshot; the same object is returned until something changes. */
  getSnapshot(): Snapshot;
  /** Called after every snapshot change and every status change. */
  subscribe(callback: () => void): () => void;
  /** Creates a blank note at the end of `parentId` (root when null or unusable), selects it, returns its id. */
  create(parentId: string | null): string;
  update(id: string, patch: NotePatch, base?: Pick<Note, 'title' | 'blocks'>): void;
  /** Add an already validated backup as new pages. Existing notes are never replaced. */
  importArchive(json: string): number;
  refreshForBackup(): Promise<boolean>;
  unreadableData(): string;
  /** Disambiguate a failed initial read from later failures to save. */
  storageState(): 'unavailable' | 'recovery' | 'ready';
  unreadableCount(): number;
  isFirstLaunch(): boolean;
  editorKey(id: string): string;
  keepBoth(id: string): void;
  /** Only used before a WebView/tab closes, when asynchronous writes may be cut short. */
  prepareClose(): boolean;
  /** null opens the workspace root. */
  select(id: string | null): void;
  /** Expands or collapses a note in the tree. */
  toggle(id: string): void;
  /** Moves a note under `parentId`, before sibling `beforeId` (end when absent). Refuses cycles. */
  move(id: string, parentId: string | null, beforeId?: string): void;
  /** Moves a note and its live subtree to the trash. */
  trash(id: string): void;
  /**
   * Restores a trashed note with the subtree that was trashed with it; goes to the root if its parent is in the
   * trash. `undo`, right after trashing it: it keeps its parent and order, and is shown at the root meanwhile.
   */
  restore(id: string, undo?: boolean): void;
  /** Deletes a trashed note and its subtree permanently. Ignored for notes that are not in the trash. */
  purge(id: string): void;
  /** Live notes whose title or text contains every word of the query. */
  search(query: string): Note[];
  /** Writes every pending change now; resolves when done or failed (see status()). */
  flush(): Promise<void>;
  status(): SaveStatus;
  /** Retries a failed load or write immediately. */
  retry(): void;
};
