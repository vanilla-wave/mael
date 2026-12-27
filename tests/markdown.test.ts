import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeMarks, toggleMark, type Mark } from '../src/editor/markdown';

const select = (text: string, part = text) => {
  const start = text.indexOf(part);
  assert.notEqual(start, -1);
  return { text, start, end: start + part.length };
};
type Selected = ReturnType<typeof select>;
const toggle = (s: Selected, mark: Mark) => toggleMark(s.text, s, mark);
const active = (s: Selected, ...marks: Mark[]) =>
  assert.deepEqual(activeMarks(s.text, s), new Set(marks));

test('each mark preserves the selected words and surrounding text through a round trip', () => {
  const original = select('📌 На выходных ☀️ и в будни', 'выходных ☀️');
  const examples: [Mark, string][] = [
    ['bold', '**выходных ☀️**'], ['italic', '*выходных ☀️*'], ['strike', '~~выходных ☀️~~'],
    ['code', '`выходных ☀️`'], ['link', '[выходных ☀️](https://)'],
  ];
  active(original);
  for (const [mark, expected] of examples) {
    const applied = toggle(original, mark);
    assert.deepEqual(applied, select('📌 На ' + expected + ' и в будни', mark === 'link' ? 'https://' : 'выходных ☀️'));
    active(applied, mark);
    assert.deepEqual(toggle(applied, mark), original);
  }
});

test('ignore edge whitespace, leave empty selections and stale offsets alone', () => {
  const s = select('a   слово\u00a0\tб', '  слово\u00a0\t');
  const wrapped = toggle(s, 'bold');
  assert.deepEqual(wrapped, select('a   **слово**\u00a0\tб', 'слово'));
  assert.deepEqual(toggle(wrapped, 'bold'), select(s.text, 'слово'));
  for (const input of [select(''), select('   '), { text:'a', start:0, end:0 },
    { text:'a', start:0, end:3 }, { text:'🌻', start:1, end:2 }]) {
    active(input);
    assert.deepEqual(toggle(input, 'link'), input);
  }
});

test('bold and italic toggle independently in either order, including under a strike', () => {
  const plain = select('Раз два три', 'два');
  const bold = toggle(plain, 'bold');
  const italic = toggle(plain, 'italic');
  const both = toggle(bold, 'italic');
  assert.deepEqual(both, select('Раз ***два*** три', 'два'));
  assert.deepEqual(toggle(italic, 'bold'), both);
  active(bold, 'bold');
  active(italic, 'italic');
  active(both, 'bold', 'italic');
  assert.deepEqual(toggle(both, 'bold'), italic);
  assert.deepEqual(toggle(both, 'italic'), bold);
  const strike = toggle(both, 'strike');
  active(strike, 'bold', 'italic', 'strike');
  assert.deepEqual(toggle(strike, 'bold'), select('Раз *~~два~~* три', 'два'));
});

test('code uses a longer fence and padding if a backtick touches an edge', () => {
  for (const [value, literal] of [
    ['a`b``c', '```a`b``c```'],
    ['`функция', '`` `функция ``'],
    ['пример`', '`` пример` ``'],
    ['``', '``` `` ```'],
  ]) {
    const original = select('до ' + value + ' после', value);
    const applied = toggle(original, 'code');
    assert.equal(applied.text, 'до ' + literal + ' после');
    assert.equal(applied.text.slice(applied.start, applied.end), value);
    active(applied, 'code');
    assert.deepEqual(toggle(applied, 'code'), original);
  }
});

test('links can be removed by selecting the caption, the edited URL or the whole link', () => {
  const url = 'https://example.org/wiki/Москва_(река)';
  const caption = 'Карта [PDF]';
  const link = '[' + caption + '](' + url + ')';
  const text = 'См. ' + link + ' и [парк](https://example.org/park)';
  for (const part of [caption, url, link]) {
    const s = select(text, part);
    active(s, 'link');
    assert.deepEqual(toggle(s, 'link'), select('См. Карта [PDF] и [парк](https://example.org/park)', caption));
  }
  active(select(text, 'Москва'));
  active(select('[не ссылка](https://', 'не ссылка'));
});

test('selecting the complete syntax removes it without consuming adjacent markup', () => {
  for (const [input, mark] of [['**дело**', 'bold'], ['*дело*', 'italic'], ['~~дело~~', 'strike'], ['`дело`', 'code']] as const) {
    const s = select(input + ' и ' + input, input);
    active(s, mark);
    assert.deepEqual(toggle(s, mark), select('дело и ' + input, 'дело'));
    active(select(input + ' и ' + input));
  }
});

test('a fully selected combined mark still exposes both toggles', () => {
  const both = select('***утро***');
  active(both, 'bold', 'italic');
  assert.equal(toggle(both, 'bold').text, '*утро*');
  assert.equal(toggle(both, 'italic').text, '**утро**');
  active(select('~~[**отчёт**](https://example.org)~~'), 'bold', 'strike', 'link');
});

test('literal brackets and backslashes in a caption round-trip via its URL', () => {
  for (const value of ['Текст]', '[Текст', 'файл [2]', 'путь\\', 'C:\\путь\\[корень]']) {
    const caption = select('до ' + value + ' после', value);
    const applied = toggle(caption, 'link');
    assert.equal(applied.text.slice(applied.start, applied.end), 'https://');
    active(applied, 'link');
    assert.deepEqual(toggle(applied, 'link'), caption);
  }
});
