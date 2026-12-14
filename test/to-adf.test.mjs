import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toAdf, twgTextArgs, isWiki } from '../lib/to-adf.mjs';

const kinds = (doc) => doc.content.map((b) => b.type);

test('wiki markup becomes headings, nested lists, code and links', () => {
  const doc = toAdf('h3. Goal\nMake the {{report}} endpoint return 200.\n\nh3. Today\n* It fails when &#34;Today&#34; is empty.\n** Seen in an *integration* test.\n* See [the docs|https://example.com/docs].\n\n{code:java}\nint a = 1;\n{code}');
  assert.deepEqual(kinds(doc), ['heading', 'paragraph', 'heading', 'bulletList', 'codeBlock']);
  assert.equal(doc.content[0].attrs.level, 3);
  assert.deepEqual(doc.content[1].content[1], { type: 'text', text: 'report', marks: [{ type: 'code' }] });
  const list = doc.content[3];
  assert.equal(list.content.length, 2);
  assert.equal(list.content[0].content[0].content[0].text, 'It fails when "Today" is empty.');
  assert.equal(list.content[0].content[1].type, 'bulletList');
  assert.deepEqual(list.content[0].content[1].content[0].content[0].content[1], { type: 'text', text: 'integration', marks: [{ type: 'strong' }] });
  assert.deepEqual(list.content[1].content[0].content[1].marks, [{ type: 'link', attrs: { href: 'https://example.com/docs' } }]);
  assert.equal(doc.content[4].attrs.language, 'java');
  assert.equal(doc.content[4].content[0].text, 'int a = 1;');
});

test('Markdown works too: headings, ordered lists, bold, code fences and tables', () => {
  const s = '## Change\n1. Treat an empty sum as **0**.\n2. Add a test for `GET /stats`.\n\n```sql\nselect 1\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |';
  assert.equal(isWiki(s), false);
  const doc = toAdf(s);
  assert.deepEqual(kinds(doc), ['heading', 'orderedList', 'codeBlock', 'table']);
  assert.deepEqual(doc.content[1].content[0].content[0].content[1], { type: 'text', text: '0', marks: [{ type: 'strong' }] });
  assert.equal(doc.content[3].content[0].content[0].type, 'tableHeader');
  assert.equal(doc.content[3].content[1].content[1].type, 'tableCell');
});

test('twg arguments: Markdown and wiki text go as HTML with the format flag; plain text, ADF and a named format stay', () => {
  const a = twgTextArgs(['jira', 'workitem', 'create', '--summary', 'X', '--description', 'h3. Goal\nFix it'], () => '');
  assert.deepEqual(a.slice(0, 5), ['jira', 'workitem', 'create', '--summary', 'X']);
  assert.deepEqual(a.slice(5), ['--description', '<h3>Goal</h3><p>Fix it</p>', '--description-format', 'html']);
  assert.deepEqual(twgTextArgs(['jira', 'workitem', 'comment', 'create', '--body', 'Looks good'], () => ''), ['jira', 'workitem', 'comment', 'create', '--body', 'Looks good']);
  const adf = JSON.stringify(toAdf('## x'));
  assert.deepEqual(twgTextArgs(['--body', adf], () => ''), ['--body', adf]);
  assert.deepEqual(twgTextArgs(['--body', '## Done', '--body-format', 'markdown'], () => ''), ['--body', '## Done', '--body-format', 'markdown']);
  const t = twgTextArgs(['jira', 'workitem', 'transition', '--id', 'A-1', '--transition-id', '3', '--transition-comment=**done**'], () => '');
  assert.deepEqual(t.slice(-4), ['--transition-comment', '<p><b>done</b></p>', '--transition-comment-format', 'html']);
});

test('twg arguments: files are read from the chat\'s folder and go on absolute, converted into a new file', () => {
  const written = {};
  const write = (name, text) => { written[name] = text; return `/tmp/cs/${name}`; };
  const f = twgTextArgs(['jira', 'workitem', 'update', '--id', 'A-1', '--description-file', 'd.md'], (p) => { assert.equal(p, '/w/d.md'); return '## Goal\n- one'; }, '/w', write);
  assert.deepEqual(f, ['jira', 'workitem', 'update', '--id', 'A-1', '--description-file', '/tmp/cs/description.html', '--description-format', 'html']);
  assert.equal(written['description.html'], '<h2>Goal</h2><ul><li><p>one</p></li></ul>');
  assert.deepEqual(twgTextArgs(['--body-file', 'c.md'], () => { throw new Error('outside'); }, '/w', write), ['--body-file', '/w/c.md']);
  assert.deepEqual(twgTextArgs(['--body-file', 'c.txt'], () => 'plain words', '/w', write), ['--body-file', '/w/c.txt']);
});

test('plain ADF holding wiki text is found again', async () => {
  const { plainAdfText, hasLiteralMarkup } = await import('../lib/to-adf.mjs');
  const doc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'h3. Goal' }, { type: 'hardBreak' }, { type: 'text', text: 'Fix {{x}}' }] }] };
  assert.equal(plainAdfText(doc), 'h3. Goal\nFix {{x}}');
  assert.equal(hasLiteralMarkup('h3. Goal\nFix'), true);
  assert.equal(hasLiteralMarkup('Just a sentence. And another - with a dash.'), false);
  assert.equal(plainAdfText(toAdf('## Real\n\ntext')), null);
});
