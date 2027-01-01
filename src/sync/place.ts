// Where an installation runs, for the sync engine's `place`: the same on every start there, another after the
// app's data is restored or copied somewhere else. A phone keeps a random marker in its cache directory, which
// neither a backup nor a transfer to a new phone carries.

/** The part of a file the marker needs (expo-file-system's File). */
export type MarkerFile = {
  exists: boolean; textSync(): string; create(options?: { overwrite?: boolean; intermediates?: boolean }): void; write(text: string): void;
};

/** The place the marker names, a new marker where there is none; null when the file cannot be used. */
export function markedPlace(open: () => MarkerFile, make: () => string): string | null {
  try {
    const file = open();
    const text = file.exists ? file.textSync().trim() : '';
    if (text) return text;
    const place = make();
    file.create({ overwrite: true, intermediates: true });
    file.write(place);
    return place;
  } catch {
    return null;
  }
}
