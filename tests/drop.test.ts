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
  // Visible rows: a { a1 { a1x }, a2 }, b, c
  const open: Snapshot = { ...s, expanded: ['a', 'a1'] };
  const top = { y: 2, height: 32 }, middle = { y: 16, height: 32 }, bottom = { y: 30, height: 32 };

  test('the middle nests, whatever the horizontal travel', () => {
    for (const dx of [-90, 0, 90]) {
      assert.deepEqual(dropAt(open, 'c', 'a', { ...middle, dx }), { rowId: 'a', position: 'inside', move: { parentId: 'a' } });
    }
  });

  test('both sides of a gap give the same drop at every level', () => {
    const rows = ['a', 'a1', 'a1x', 'a2', 'b', 'c'];
    const drags = [...rows.map((id) => [open, id] as const), [s, 'c'] as const];
    for (const [tree, drag] of drags) {
      const visible = tree === s ? rows.filter((id) => id !== 'a1x') : rows;
      for (let i = 1; i < visible.length; i++) {
        const pair = [visible[i - 1], visible[i]];
        if (pair.some((id) => dropAt(tree, drag, id, middle) === null || id === drag)) continue;
        for (const dx of [-60, -30, 0, 30, 60]) {
          assert.deepEqual(dropAt(tree, drag, pair[0], { ...bottom, dx }), dropAt(tree, drag, pair[1], { ...top, dx }),
            `${drag} between ${pair} at ${dx}`);
        }
      }
    }
  });

  test('below an expanded parent is the place before its first child', () => {
    assert.deepEqual(dropAt(open, 'c', 'a', bottom), { rowId: 'a1', position: 'before', move: { parentId: 'a', beforeId: 'a1' } });
  });

  test('below a branch the note keeps its level, sideways travel or the left edge changes it', () => {
    const outer = { rowId: 'b', position: 'before', move: { parentId: null, beforeId: 'b' } };
    const inner = { rowId: 'a2', position: 'after', move: { parentId: 'a' } };
    assert.deepEqual(dropAt(open, 'c', 'a2', bottom), outer);
    assert.deepEqual(dropAt(open, 'c', 'a2', { ...bottom, dx: 23 }), outer);
    assert.deepEqual(dropAt(open, 'c', 'a2', { ...bottom, dx: 24 }), inner);
    assert.deepEqual(dropAt(open, 'a1', 'a2', bottom), inner);
    assert.deepEqual(dropAt(open, 'a1', 'a2', { ...bottom, dx: -24 }), outer);
    assert.deepEqual(dropAt(open, 'a1', 'a2', { ...bottom, edge: true }), outer);
  });

  test('over its own row a note only changes level', () => {
    for (const point of [top, middle, bottom]) {
      assert.equal(dropAt(open, 'a2', 'a2', point)?.move, null);
      assert.deepEqual(dropAt(open, 'a2', 'a2', { ...point, dx: -30 })?.move, { parentId: null, beforeId: 'b' });
      assert.equal(dropAt(open, 'b', 'b', { ...point, dx: -30 })?.move, null);
    }
    assert.equal(dropAt(open, 'a1', 'a1', { ...middle, dx: -90 })?.move, null, 'siblings below hold the level');
  });

  test('the end of the tree can leave every branch', () => {
    const tail: Snapshot = { ...open, notes: { ...open.notes, d: note('d', 'c', 0), e: note('e', 'd', 0) }, expanded: ['c', 'd'] };
    assert.equal(dropAt(tail, 'e', 'e', middle)?.move, null);
    assert.deepEqual(dropAt(tail, 'e', 'e', { ...middle, dx: -24 }), { rowId: 'd', position: 'after', move: { parentId: 'c' } });
    assert.deepEqual(dropAt(tail, 'e', 'e', { ...middle, dx: -48 }), { rowId: 'c', position: 'after', move: { parentId: null } });
  });

  test('an unchanged place is allowed without a move, a cycle is refused', () => {
    assert.equal(dropAt(open, 'b', 'c', top)?.move, null);
    assert.equal(dropAt(open, 'a2', 'a', middle)?.move, null);
    assert.equal(dropAt(open, 'a', 'a1x', bottom), null);
    assert.equal(dropAt(open, 'gone', 'a', middle), null);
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

test('a move to the top level names the workspace when it has a name', async () => {
  const { moveWithUndo } = await import('../src/ui/drop');
  const store = await openStoreWith(s, memoryBackend());
  const said: string[] = [];
  const ui = { store, attempt: (run: () => void) => run(), toast: (message: string) => { said.push(message); } };
  moveWithUndo({ ...ui, workspaceName: 'Дом' }, 'a1', { parentId: null });
  moveWithUndo(ui, 'a2', { parentId: null });
  assert.deepEqual(said, ['«a1» → Дом', '«a2» → Верхний уровень']);
  await store.flush();
});
