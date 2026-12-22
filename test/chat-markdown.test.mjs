// Chat answers' Markdown (web/js/50-chat.js md()): fenced code blocks in the shapes agents write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const web = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'js');
const core = readFileSync(join(web, '10-core.js'), 'utf8');
const src = readFileSync(join(web, '50-chat.js'), 'utf8');
const ctx = vm.createContext({});
// Just the Markdown functions, with the page's helpers stubbed: links and cards aren't tested here.
vm.runInContext(`${core.match(/^const esc = .*$/m)[0]}
const icon = () => ''; const linkify = (t) => esc(t); const highlight = (t) => '<hl>' + esc(t) + '</hl>';
const choicesCard = (b) => '<choices>' + esc(b) + '</choices>'; const rememberCard = () => ''; const newTaskCard = () => '';
const chat = {}; let standupData = null; const state = {};
const jiraBaseGuess = () => '';
${src.slice(src.indexOf('let mdDoc = null;'), src.indexOf('// "Question\\n'))}
this.md = md; this.mdDocument = mdDocument;`, ctx);
const { md, mdDocument } = ctx;
const codes = (html) => [...html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => m[1]);

test('a plain fence and one with a language are code, the text around them is not', () => {
  const h = md('Run this:\n\n```bash\nnpm test\n```\n\nThen **check**.');
  assert.deepEqual(codes(h), ['npm test']);
  assert.match(h, /<p>Run this:<\/p>/);
  assert.match(h, /<b>check<\/b>/);
  assert.doesNotMatch(h, /```/);
});

test('an indented fence inside a numbered list is code, its indent taken off', () => {
  const h = md('1. Install:\n   ```sh\n   npm ci\n     --quiet\n   ```\n2. Run it');
  assert.deepEqual(codes(h), ['npm ci\n  --quiet']);
  assert.doesNotMatch(h, /```/);
  assert.match(h, /<ol start="2"><li>Run it/);
});

test('languages written with extras still open a fence', () => {
  for (const open of ['```c++', '```js title="a.js"', '```{.python}', '```  python  ', '```objective-c']) {
    const h = md(`${open}\nx = 1\n\`\`\``);
    assert.deepEqual(codes(h), ['x = 1'], open);
  }
});

test('a longer fence holds a shorter one, and ~~~ fences work', () => {
  assert.deepEqual(codes(md('````md\n```js\nx\n```\n````')), ['```js\nx\n```']);
  assert.deepEqual(codes(md('~~~\n```\n~~~')), ['```']);
});

test('code keeps its Markdown and HTML as text', () => {
  assert.deepEqual(codes(md('```\n# not a heading\n- not a list\n<b>x</b> **y**\n```')), ['# not a heading\n- not a list\n&lt;b&gt;x&lt;/b&gt; **y**']);
});

test('two blocks in a row, and an empty one', () => {
  assert.deepEqual(codes(md('```\na\n```\n```\nb\n```\n```\n```')), ['a', 'b', '']);
});

test('Windows line endings', () => {
  assert.deepEqual(codes(md('```js\r\nx\r\n```\r\nafter')), ['x']);
});

test('mid-answer: an open fence shows as code so far, a bare opening line shows nothing yet', () => {
  assert.deepEqual(codes(md('Here:\n```js\nconst a = 1;\n')), ['const a = 1;']);
  const h = md('Here:\n```js');
  assert.deepEqual(codes(h), []);
  assert.doesNotMatch(h, /```/);
});

test('``` on one line with text is inline code, as are double-backtick spans', () => {
  assert.match(md('Use ```npm test``` now'), /Use <code>npm test<\/code> now/);
  assert.match(md('Type `` a `b` c `` here'), /<code>a `b` c<\/code>/);
  assert.match(md('plain `x` stays'), /<code>x<\/code>/);
});

test('a ```choices block is still a card, and waits while open', () => {
  assert.match(md('```choices\nPick\n- A\n```'), /<choices>/);
  assert.equal(md('```choices\nPick\n'), '');
});

test('a fence inside a quote is code inside the quote', () => {
  const h = md('> Comment:\n> ```\n> x\n> ```');
  assert.match(h, /<blockquote[\s\S]*<pre><code>x<\/code><\/pre>/);
});

test('the Markdown viewer highlights by language', () => {
  assert.match(mdDocument('```js\nconst a = 1;\n```', '/d'), /<hl>const a = 1;<\/hl>/);
});

test('steps whose commands are fenced under each list item: each command is its own block', () => {
  const h = md([
    '1. Check that the jobs exist:',
    '   ```',
    '   tool jobs list | grep -E \'nightly_(a|b)\'',
    '   ```',
    '   The `paused` column should say `False`.',
    '',
    '2. Start both:',
    '   ```',
    '   tool jobs start nightly_a',
    '   tool jobs start nightly_b',
    '   ```',
    '',
    '3. Follow them:',
    '   ```bash',
    '   tool jobs runs nightly_a | head -5',
    '   ```',
  ].join('\n'));
  assert.deepEqual(codes(h), ["tool jobs list | grep -E &#39;nightly_(a|b)&#39;", 'tool jobs start nightly_a\ntool jobs start nightly_b', 'tool jobs runs nightly_a | head -5']);
  assert.doesNotMatch(h, /```/);
  assert.match(h, /<code>paused<\/code>/);
});
