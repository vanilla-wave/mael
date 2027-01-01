// A notebook of many pages for measuring, the same on every run: most pages 1 to 3 KB, one in fifty
// about 50 KB, under a tree up to about 40 levels deep.

/** A small seeded random generator, so every run builds the same notebook. */
function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ('план маршрут встреча книга заметка список покупки идея проект отпуск работа дом сад кухня рецепт ' +
  'погода письмо звонок вопрос ответ неделя месяц город поезд билет музей река лес гора море остров ' +
  'review draft budget deadline sprint meeting notes summary release кофе чай хлеб 2027 12 ✓ — «цитата»').split(' ');

function sentence(next, length) {
  let out = '';
  while (out.length < length) out += (out ? ' ' : '') + WORDS[Math.floor(next() * WORDS.length)];
  return out[0].toUpperCase() + out.slice(1) + '.';
}

const TYPES = ['text', 'text', 'text', 'bullet', 'todo', 'h2', 'number', 'quote'];

/** `count` pages: id → note, as the store keeps them. */
export function largeNotebook(count = 10_000, seed = 1) {
  const next = random(seed);
  const notes = {};
  const ids = [];
  const depth = new Map();
  const time = 1_767_000_000_000;
  for (let i = 0; i < count; i++) {
    const id = `${(i * 2654435761 >>> 0).toString(16).padStart(8, '0')}-${i.toString(36).padStart(4, '0')}-4a1b-9c2d-${String(i).padStart(12, '0')}`;
    // One in thirty at the root; otherwise under a recent page, so that branches grow deep.
    let parentId = null;
    if (i && next() > 1 / 30) {
      const back = Math.min(i, 1 + Math.floor(next() * next() * 200));
      const candidate = ids[i - back];
      if (depth.get(candidate) < 40) parentId = candidate;
    }
    depth.set(id, parentId ? depth.get(parentId) + 1 : 0);
    const size = next() < 0.02 ? 48_000 + Math.floor(next() * 4000) : 1000 + Math.floor(next() * 2000);
    const blocks = [];
    let length = 0;
    for (let b = 0; length < size; b++) {
      const type = TYPES[Math.floor(next() * TYPES.length)];
      const text = sentence(next, 40 + Math.floor(next() * 200));
      blocks.push({ id: `b${b}`, type, text, ...(type === 'todo' ? { checked: next() < 0.3 } : {}) });
      length += text.length + 30;
    }
    notes[id] = {
      id, parentId, title: sentence(next, 10 + Math.floor(next() * 30)).slice(0, -1), icon: next() < 0.2 ? '📄' : '', cover: '',
      blocks, favorite: next() < 0.01, deletedAt: null, createdAt: time + i, updatedAt: time + i, order: i,
    };
    ids.push(id);
  }
  return notes;
}
