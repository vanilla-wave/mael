import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Block } from '../src/core';
import {
  TITLE,
  History,
  applyMultilineChange,
  backspaceAtStart,
  createBlock,
  deleteAtEnd,
  diffText,
  duplicateBlock,
  filterCommands,
  listNumbers,
  indentList,
  markdownShortcut,
  moveBlock,
  moveBlockTo,
  parseLine,
  pasteTitle,
  serializeDoc,
  removeBlock,
  setBlockType,
  splitBlock,
  stripSlash,
  toggleChecked,
  updateSlash,
  webLinks,
} from '../src/editor/model';

const b = (id: string, type: Block['type'], text = '', checked?: boolean): Block =>
  type === 'todo' ? { id, type, text, checked: !!checked } : { id, type, text };
const shape = (blocks: Block[]) => blocks.map((x) => `${x.type}:${x.text}${x.checked ? '✓' : ''}`);

test('diffText finds insertion and caret', () => {
  assert.deepEqual(diffText('abcdef', 'abcXdef'), { start: 3, oldEnd: 3, inserted: 'X', caret: 4 });
  assert.deepEqual(diffText('aaa', 'aaaa'), { start: 3, oldEnd: 3, inserted: 'a', caret: 4 });
  assert.deepEqual(diffText('hello world', 'hello'), { start: 5, oldEnd: 11, inserted: '', caret: 5 });
});

test('splitBlock splits text and continues list types', () => {
  const r = splitBlock([b('a', 'bullet', 'onetwo')], 'a', 3)!;
  assert.deepEqual(shape(r.blocks), ['bullet:one', 'bullet:two']);
  assert.equal(r.focus!.id, r.blocks[1].id);
  assert.equal(r.focus!.caret, 0);

  const h = splitBlock([b('a', 'h1', 'Title')], 'a', 5)!;
  assert.deepEqual(shape(h.blocks), ['h1:Title', 'text:']);

  const todo = splitBlock([b('a', 'todo', 'done', true)], 'a', 4)!;
  assert.deepEqual(shape(todo.blocks), ['todo:done✓', 'todo:']);
});

test('splitBlock on empty list item turns it into text', () => {
  const r = splitBlock([b('a', 'number', '')], 'a', 0)!;
  assert.deepEqual(shape(r.blocks), ['text:']);
  assert.deepEqual(r.focus, { id: 'a', caret: 0 });
});

test('splitBlock at start inserts a block above and keeps focus', () => {
  const r = splitBlock([b('a', 'h2', 'Heading')], 'a', 0)!;
  assert.deepEqual(shape(r.blocks), ['text:', 'h2:Heading']);
  assert.deepEqual(r.focus, { id: 'a', caret: 0 });
});

test('splitBlock replaces a selection', () => {
  const r = splitBlock([b('a', 'text', 'abcdef')], 'a', 4, 1)!;
  assert.deepEqual(shape(r.blocks), ['text:a', 'text:ef']);
});

test('backspaceAtStart converts, joins, and reaches the title', () => {
  const doc = { title: 'T', blocks: [b('a', 'text', 'one'), b('b', 'bullet', 'two')] };
  const r1 = backspaceAtStart(doc, 'b')!;
  assert.deepEqual(shape(r1.blocks), ['text:one', 'text:two']);
  const r2 = backspaceAtStart({ ...doc, blocks: r1.blocks }, 'b')!;
  assert.deepEqual(shape(r2.blocks), ['text:onetwo']);
  assert.deepEqual(r2.focus, { id: 'a', caret: 3 });

  const r3 = backspaceAtStart({ title: 'T', blocks: [b('a', 'text', ''), b('b', 'text', 'x')] }, 'a')!;
  assert.deepEqual(shape(r3.blocks), ['text:x']);
  assert.deepEqual(r3.focus, { id: TITLE, caret: 1 });

  const r4 = backspaceAtStart({ title: 'Ti', blocks: [b('a', 'text', 'tle')] }, 'a')!;
  assert.equal(r4.title, 'Title');
  assert.equal(r4.blocks.length, 1);
  assert.equal(r4.blocks[0].text, '');
});

test('backspace after a divider removes the divider', () => {
  const r = backspaceAtStart({ title: '', blocks: [b('a', 'text', 'x'), b('d', 'divider'), b('c', 'text', 'y')] }, 'c')!;
  assert.deepEqual(shape(r.blocks), ['text:x', 'text:y']);
  assert.deepEqual(r.focus, { id: 'c', caret: 0 });
});

test('deleteAtEnd pulls the next block in', () => {
  const r = deleteAtEnd([b('a', 'text', 'ab'), b('b', 'h1', 'cd')], 'a')!;
  assert.deepEqual(shape(r.blocks), ['text:abcd']);
  assert.deepEqual(r.focus, { id: 'a', caret: 2 });
  assert.equal(deleteAtEnd([b('a', 'text', 'ab')], 'a'), null);
});

test('remove, duplicate, move', () => {
  const blocks = [b('a', 'text', 'a'), b('b', 'text', 'b'), b('c', 'text', 'c')];
  const rm = removeBlock(blocks, 'b')!;
  assert.deepEqual(shape(rm.blocks), ['text:a', 'text:c']);
  assert.deepEqual(rm.focus, { id: 'a', caret: 1 });
  const only = removeBlock([b('a', 'text', 'a')], 'a')!;
  assert.equal(only.blocks.length, 1);
  assert.equal(only.blocks[0].text, '');

  const dup = duplicateBlock(blocks, 'a')!;
  assert.deepEqual(shape(dup.blocks), ['text:a', 'text:a', 'text:b', 'text:c']);
  assert.notEqual(dup.blocks[0].id, dup.blocks[1].id);

  assert.deepEqual(moveBlock(blocks, 'a', 1)!.map((x) => x.id), ['b', 'a', 'c']);
  assert.equal(moveBlock(blocks, 'a', -1), null);
  assert.deepEqual(moveBlockTo(blocks, 'a', 3)!.map((x) => x.id), ['b', 'c', 'a']);
  assert.deepEqual(moveBlockTo(blocks, 'c', 0)!.map((x) => x.id), ['c', 'a', 'b']);
  assert.equal(moveBlockTo(blocks, 'b', 2), null);
});

test('setBlockType handles todo and divider', () => {
  const t = setBlockType([b('a', 'text', 'x')], 'a', 'todo')!;
  assert.deepEqual(t.blocks[0], { id: 'a', type: 'todo', text: 'x', checked: false });
  const back = setBlockType(t.blocks, 'a', 'text')!;
  assert.equal('checked' in back.blocks[0], false);

  const d = setBlockType([b('a', 'text', '')], 'a', 'divider')!;
  assert.deepEqual(shape(d.blocks), ['divider:', 'text:']);
  assert.equal(d.focus!.id, d.blocks[1].id);

  const d2 = setBlockType([b('a', 'text', 'keep')], 'a', 'divider')!;
  assert.deepEqual(shape(d2.blocks), ['text:keep', 'divider:', 'text:']);
});

test('toggleChecked', () => {
  assert.equal(toggleChecked([b('a', 'todo', 'x')], 'a')![0].checked, true);
  assert.equal(toggleChecked([b('a', 'text', 'x')], 'a'), null);
});

test('listNumbers restarts after other blocks', () => {
  const blocks = [b('1', 'number'), b('2', 'number'), b('3', 'text'), b('4', 'number')];
  assert.deepEqual(listNumbers(blocks), [1, 2, 0, 1]);
});

test('markdown shortcuts fire on the typed space only', () => {
  assert.deepEqual(markdownShortcut('#', '# ', 'text'), { type: 'h1', text: '', checked: undefined });
  assert.deepEqual(markdownShortcut('##', '## ', 'text')!.type, 'h2');
  assert.deepEqual(markdownShortcut('-', '- ', 'text')!.type, 'bullet');
  assert.deepEqual(markdownShortcut('1.', '1. ', 'text')!.type, 'number');
  assert.deepEqual(markdownShortcut('[]', '[] ', 'text')!.type, 'todo');
  assert.deepEqual(markdownShortcut('[x]', '[x] ', 'text'), { type: 'todo', text: '', checked: true });
  assert.deepEqual(markdownShortcut('>', '> ', 'text')!.type, 'quote');
  assert.deepEqual(markdownShortcut('-hello', '- hello', 'text'), { type: 'bullet', text: 'hello', checked: undefined });
  assert.deepEqual(markdownShortcut('--', '---', 'text'), { type: 'divider', text: '' });
  // Typing later in the line must not trigger.
  assert.equal(markdownShortcut('- a', '- ab', 'text'), null);
  // Same type keeps the literal characters.
  assert.equal(markdownShortcut('-', '- ', 'bullet'), null);
  // A paste (more than one char) is not a shortcut.
  assert.equal(markdownShortcut('', '# ', 'text'), null);
});

test('parseLine understands pasted markdown', () => {
  assert.deepEqual(parseLine('# Big'), { type: 'h1', text: 'Big' });
  assert.deepEqual(parseLine('### Small'), { type: 'h2', text: 'Small' });
  assert.deepEqual(parseLine('- [x] done'), { type: 'todo', text: 'done', checked: true });
  assert.deepEqual(parseLine('* item'), { type: 'bullet', text: 'item' });
  assert.deepEqual(parseLine('12. item'), { type: 'number', text: 'item' });
  assert.deepEqual(parseLine('> said'), { type: 'quote', text: 'said' });
  assert.deepEqual(parseLine('---'), { type: 'divider', text: '' });
  assert.deepEqual(parseLine('plain  '), { type: 'text', text: 'plain' });
});

test('Enter arriving as a newline in the text splits the block', () => {
  const r = applyMultilineChange([b('a', 'bullet', 'onetwo')], 'a', 'one\ntwo')!;
  assert.deepEqual(shape(r.blocks), ['bullet:one', 'bullet:two']);
  assert.equal(applyMultilineChange([b('a', 'text', 'x')], 'a', 'xy'), null);
});

test('multi-line paste creates blocks and keeps the tail', () => {
  const r = applyMultilineChange([b('a', 'text', 'startEND')], 'a', 'start pasted\n\n- item\n[ ] task\nlastEND')!;
  assert.deepEqual(shape(r.blocks), ['text:start pasted', 'text:', 'text:- item', 'text:[ ] task', 'text:lastEND']);
  const last = r.blocks[4];
  assert.deepEqual(r.focus, { id: last.id, caret: 4 });

  const md = applyMultilineChange([b('a', 'text', '')], 'a', '# Title\nbody\r\n')!;
  assert.deepEqual(shape(md.blocks), ['text:# Title', 'text:body', 'text:']);
  assert.deepEqual(md.focus, { id: md.blocks[2].id, caret: 0 });
});

test('soft line breaks already in the block are kept', () => {
  assert.equal(applyMultilineChange([b('a', 'text', 'a\nb')], 'a', 'a\nbc'), null);
});

test('filterCommands ranks by label and keywords (ru + en)', () => {
  assert.equal(filterCommands('')[0].id, 'text');
  assert.equal(filterCommands('h1')[0].id, 'h1');
  assert.equal(filterCommands('заго')[0].id, 'h1');
  assert.equal(filterCommands('todo')[0].id, 'todo');
  assert.equal(filterCommands('цит')[0].id, 'quote');
  assert.equal(filterCommands('удал')[0].id, 'delete');
  assert.equal(filterCommands('удал', { actions: false }).length, 0);
  assert.equal(filterCommands('zzzz').length, 0);
});

test('slash state follows typing and closes', () => {
  let s = updateSlash(null, 'a', '', '/');
  assert.deepEqual(s, { id: 'a', start: 0, query: '' });
  s = updateSlash(s, 'a', '/', '/за');
  assert.deepEqual(s, { id: 'a', start: 0, query: 'за' });
  assert.equal(updateSlash(s, 'a', '/за', ''), null);
  assert.equal(updateSlash(null, 'a', 'and', 'and/'), null);
  assert.deepEqual(updateSlash(null, 'a', 'and ', 'and /'), { id: 'a', start: 4, query: '' });
  assert.equal(updateSlash({ id: 'a', start: 0, query: 'zzz' }, 'a', '/zzz', '/zzz '), null);
  assert.deepEqual(stripSlash('ab /h1 cd', { id: 'a', start: 3, query: 'h1' }), { text: 'ab  cd', caret: 3 });
});

test('History coalesces typing and supports undo/redo', () => {
  let t = 0;
  const h = new History({ now: () => t });
  const s0 = { title: '', blocks: [] };
  const s1 = { title: 'a', blocks: [] };
  const s2 = { title: 'ab', blocks: [] };
  h.record(s0, 'title');
  t = 100;
  h.record(s1, 'title');
  assert.deepEqual(h.undo(s2), s0);
  assert.deepEqual(h.redo(s0), s2);
  t = 5000;
  h.record(s2, 'title');
  assert.equal(h.canUndo, true);
  assert.deepEqual(h.undo({ title: 'abc', blocks: [] }), s2);
  assert.deepEqual(h.undo(s2), s0);
  assert.equal(h.undo(s0), null);
});

test('createBlock ids are unique', () => {
  const ids = new Set(Array.from({ length: 500 }, () => createBlock().id));
  assert.equal(ids.size, 500);
});

test('a matching prefix in the untouched suffix does not move the paste or slash caret', () => {
  const block = b('a', 'text', 'abc');
  const paste = diffText('abc', 'abc\nxyzabc', { start: 0, end: 0 });
  const result = applyMultilineChange([block], 'a', 'abc\nxyzabc', paste)!;
  assert.deepEqual(shape(result.blocks), ['text:abc', 'text:xyzabc']);
  assert.deepEqual(result.focus, { id: result.blocks[1].id, caret: 3 });

  const slash = { id: 'a', start: 0, query: '' };
  const typed = diffText('/text', '/ttext', { start: 1, end: 1 });
  const next = updateSlash(slash, 'a', '/text', '/ttext', typed)!;
  assert.deepEqual(stripSlash('/ttext', next), { text: 'text', caret: 0 });
  assert.deepEqual(diffText('abc', 'ab', { start: 3, end: 3 }), diffText('abc', 'ab'));
  assert.equal(markdownShortcut(' hello', '# hello', 'text'), null);
});

test('ordinary paste leaves contract numbers, thresholds and whitespace intact', () => {
  const raw = '12. Проверить\n15. Получить\n\nПорог премии\n>500 заказов  \n  ';
  const result = applyMultilineChange([b('a', 'text')], 'a', raw)!;
  assert.equal(serializeDoc({ title: '', blocks: result.blocks }), raw);
  assert.equal(markdownShortcut('27.', '27. ', 'text'), null);
  assert.deepEqual(parseLine('>500'), {type:'text', text:'>500'});
});

test('paste into a title preserves all other lines and the existing document', () => {
  const doc = { title: 'Начало конца', blocks: [b('a', 'text', 'Старая строка')] };
  const result = pasteTitle(doc, diffText(doc.title, 'Начало записи\n\nПлан конца', { start: 6, end: 6 }));
  assert.equal(result.title, 'Начало записи');
  assert.deepEqual(shape(result.blocks), ['text:', 'text:План конца', 'text:Старая строка']);
  assert.deepEqual(result.focus, { id: result.blocks[1].id, caret: 4 });
});

test('whole-note copying includes task state, heading and actual numbering', () => {
  const doc = { title: 'Маршрут', blocks: [
    b('a', 'h1', 'Перед поездкой'), b('b','todo','Паспорт',true),
    b('c', 'number', 'Такси'), b('d', 'number', 'Метро'),
  ] };
  assert.equal(serializeDoc(doc), 'Маршрут\n# Перед поездкой\n- [x] Паспорт\n1. Такси\n2. Метро');
});

test('nested lists preserve numbering and indentation through splits and outdents', () => {
  const items = [b('a', 'number', 'Дом'), b('b', 'number', 'Ремонт'), b('c', 'number', 'Сад')];
  const nested = indentList(items, 'b', 1)!;
  assert.deepEqual(listNumbers(nested), [1, 1, 2]);
  assert.equal(serializeDoc({title: '', blocks:nested}), '1. Дом\n  1. Ремонт\n2. Сад');
  const split = splitBlock(nested, 'b', 6)!;
  assert.equal(split.blocks[2].indent, 1);
  assert.deepEqual(listNumbers(split.blocks), [1, 1, 2, 2]);
  assert.deepEqual(indentList(nested, 'b', -1), items);
  assert.equal(indentList(items, 'a', 1), null);
  assert.equal(indentList(items, 'b', -1), null);
});

test('only explicit http(s) links are offered, without trailing punctuation', () => {
  assert.deepEqual(webLinks('См. https://example.org/выставка. Также (http://example.org/abc)'),
    ['https://example.org/выставка', 'http://example.org/abc']);
  assert.deepEqual(webLinks('file:///tmp/a text text http:// https://user:pw@example.org'), []);
  assert.deepEqual(webLinks('[Карта](https://example.org/wiki/Москва_(река))'), ['https://example.org/wiki/Москва_(река)']);
});
