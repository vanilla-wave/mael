import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { children, memoryBackend, openStoreWith, type Note, type Snapshot } from '../src/core/index';
import { dropAt, resolveDrop, zoneAt } from '../src/ui/drop';

function note(id: string, parentId: string | null, order: number, extra: Partial<Note> = {}): Note {
  return {
    id, parentId, title: id, icon: '', cover: '', blocks: [], favorite: false,
    deletedAt: null, createdAt: 1, updatedAt: 1, order, ...extra,
  };
}

// a { a1 { a1x }, a2 }, b, c, gone (trashed)
const notes = [
  note('a', null, 0), note('a1', 'a', 0), note('a2', 'a', 1), note('a1x', 'a1', 0),
  note('b', null, 1), note('c', null, 2), note('gone', null, 3, { deletedAt: 5 }),
];
const s: Snapshot = { notes: Object.fromEntries(notes.map((n) => [n.id, n])), selectedId: null, expanded: ['a'] };

describe('drop zones', () => {
  test('edges reorder, middle nests', () => {
    assert.equal(zoneAt(0, 32), 'before');
    assert.equal(zoneAt(7, 32), 'before');
    assert.equal(zoneAt(8, 32), 'inside');
    assert.equal(zoneAt(24, 32), 'inside');
    assert.equal(zoneAt(25, 32), 'after');
    assert.equal(zoneAt(32, 32), 'after');
  });
});

describe('resolveDrop', () => {
  test('inside appends to the target', () => {
    assert.deepEqual(resolveDrop(s, 'c', 'a', 'inside'), { parentId: 'a' });
    assert.deepEqual(resolveDrop(s, 'a2', 'b', 'inside'), { parentId: 'b' });
  });

  test('before and after place next to the target among its siblings', () => {
    assert.deepEqual(resolveDrop(s, 'c', 'a', 'before'), { parentId: null, beforeId: 'a' });
    assert.deepEqual(resolveDrop(s, 'c', 'a', 'after'), { parentId: null, beforeId: 'b' });
    assert.deepEqual(resolveDrop(s, 'a', 'c', 'after'), { parentId: null });
    assert.deepEqual(resolveDrop(s, 'b', 'a1', 'after'), { parentId: 'a', beforeId: 'a2' });
    assert.deepEqual(resolveDrop(s, 'a2', 'a1', 'before'), { parentId: 'a', beforeId: 'a1' });
  });

  test('refuses cycles: onto itself or its own subtree', () => {
    for (const p of ['before', 'after', 'inside'] as const) {
      assert.equal(resolveDrop(s, 'a', 'a', p), null);
      assert.equal(resolveDrop(s, 'a', 'a1', p), null);
      assert.equal(resolveDrop(s, 'a', 'a1x', p), null);
    }
  });

  test('refuses moves that change nothing', () => {
    assert.equal(resolveDrop(s, 'b', 'a', 'after'), null);
    assert.equal(resolveDrop(s, 'b', 'c', 'before'), null);
    assert.equal(resolveDrop(s, 'a2', 'a', 'inside'), null, 'already the last child');
    assert.equal(resolveDrop(s, 'a1x', 'a1', 'inside'), null);
  });

  test('refuses trashed or unknown notes', () => {
    assert.equal(resolveDrop(s, 'gone', 'a', 'inside'), null);
    assert.equal(resolveDrop(s, 'a', 'gone', 'before'), null);
    assert.equal(resolveDrop(s, 'nope', 'a', 'inside'), null);
    assert.equal(resolveDrop(s, 'a', 'nope', 'inside'), null);
  });

  test('a child moved inside its own parent is not a no-op unless already last', () => {
    assert.deepEqual(resolveDrop(s, 'a1', 'a', 'inside'), { parentId: 'a' });
  });
});

describe('dropAt', () => {
  test('combines the zone with the resolved move', () => {
    assert.deepEqual(dropAt(s, 'c', 'a', 16, 32), { position: 'inside', move: { parentId: 'a' } });
    assert.deepEqual(dropAt(s, 'c', 'a', 2, 32), { position: 'before', move: { parentId: null, beforeId: 'a' } });
    assert.equal(dropAt(s, 'b', 'a', 30, 32), null);
  });
});

describe('with the store', () => {
  test('resolved moves land where the zone says', async () => {
    const store = await openStoreWith(s, memoryBackend(), { saveDelay: 1 });
    const apply = (drag: string, target: string, p: 'before' | 'after' | 'inside') => {
      const move = resolveDrop(store.getSnapshot(), drag, target, p);
      assert.ok(move);
      store.move(drag, move.parentId, move.beforeId);
    };
    const ids = (parent: string | null) => children(store.getSnapshot(), parent).map((n) => n.id);
    apply('c', 'a1', 'inside');
    assert.deepEqual(ids('a1'), ['a1x', 'c']);
    apply('c', 'a1x', 'before');
    assert.deepEqual(ids('a1'), ['c', 'a1x']);
    apply('b', 'a', 'before');
    assert.deepEqual(ids(null), ['b', 'a']);
    apply('a2', 'b', 'inside');
    assert.ok(store.getSnapshot().expanded.includes('b'), 'target expands');
    await store.flush();
  });
});

test('undo move preserves intervening content, no-op moves never announce success', async () => {
  const { moveWithUndo } = await import('../src/ui/drop');
  const store = await openStoreWith(s, memoryBackend());
  const undo: (() => void)[] = [];
  const ui = {
    store, attempt: (run) => run(),
    toast: (_, action) => { if (action) undo.push(action.run); },
  } satisfies Pick<import('../src/ui/context').Ui, 'store' | 'attempt' | 'toast'>;
  moveWithUndo(ui, 'a', { parentId: null, beforeId: 'b' });
  assert.equal(undo.length, 0);
  moveWithUndo(ui, 'a', { parentId: 'b' });
  store.update('a', { title: 'Edited after move' });
  assert.equal(undo.length, 1);
  undo[0]();
  const result = store.getSnapshot();
  assert.equal(result.notes.a.title, 'Edited after move');
  assert.deepEqual(children(result, null).map(n => n.id), ['a', 'b', 'c']);
  await store.flush();
});
