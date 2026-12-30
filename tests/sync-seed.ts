import type { Note } from '../src/core';
import { seed } from '../src/seed';

/** The real example pages, as a fresh install made at `createdAt` holds them. */
export function notes(createdAt: number): Record<string, Note> {
  return Object.fromEntries(Object.entries(seed.notes).map(([id, n]) => [id, { ...n, createdAt, updatedAt: createdAt }]));
}
