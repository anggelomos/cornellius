import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage } from '../src/parse.ts';

const note = (type: string, body: string, wake = false, title?: string) => ({ kind: 'note', type, body, wake, ...(title ? { title } : {}) });

const cases: [string, ReturnType<typeof parseMessage> | ReturnType<typeof note>][] = [
  // Prefixes
  ['- A log is append-only', note('concept', 'A log is append-only')],
  ['!reread chapter 3', note('action', 'reread chapter 3')],
  ['! reread chapter 3', note('action', 'reread chapter 3')],
  ['?why append-only', note('question', 'why append-only')],
  ['? why append-only', note('question', 'why append-only')],
  ['just a thought', note('note', 'just a thought')],
  ['  - padded concept  ', note('concept', 'padded concept')],
  ['-5 degrees outside', note('note', '-5 degrees outside')],
  ['--flag', note('note', '--flag')],
  ['- line one\nline two', note('concept', 'line one\nline two')],
  // Wake forms
  ['@ explain this', note('note', 'explain this', true)],
  ['@', note('note', '', true)],
  ['@\nmultiline ask', note('note', 'multiline ask', true)],
  ['?@ why', note('question', 'why', true)],
  ['? @ why', note('question', 'why', true)],
  ['-@ x', note('concept', 'x', true)],
  ['- @ x', note('concept', 'x', true)],
  ['!@ x', note('action', 'x', true)],
  ['! @ x', note('action', 'x', true)],
  ['?@', note('question', '', true)],
  // Non-wake
  ['@foo is a handle', note('note', '@foo is a handle')],
  ['me@mail.com', note('note', 'me@mail.com')],
  ['hi @ you', note('note', 'hi @ you')],
  ['?@foo', note('question', '@foo')],
  ['- see @ x', note('concept', 'see @ x')],
  // Titles: `title -: body` (decision 71)
  ['Logs -: append-only, never rewritten', note('note', 'append-only, never rewritten', false, 'Logs')],
  ['- Log compaction -: keeps the last value per key', note('concept', 'keeps the last value per key', false, 'Log compaction')],
  ['?@ Lag -: why does it grow?', note('question', 'why does it grow?', true, 'Lag')],
  ['A -: b -: c', note('note', 'b -: c', false, 'A')],
  ['Título -:\nlínea uno\nlínea dos', note('note', 'línea uno\nlínea dos', false, 'Título')],
  ['no title-: here', note('note', 'no title-: here')],
  ['no title -:here', note('note', 'no title -:here')],
  ['-: no title', note('note', '-: no title')],
  ['Only a title -:', note('note', 'Only a title -:')],
  ['line one\nline two -: body', note('note', 'line one\nline two -: body')],
  // `:-` works the same way (decision 73)
  ['Logs :- append-only', note('note', 'append-only', false, 'Logs')],
  ["- Wayfinder :- It's a skill that helps you plan work", note('concept', "It's a skill that helps you plan work", false, 'Wayfinder')],
  ['- Wayfinder -: a skill', note('concept', 'a skill', false, 'Wayfinder')],
  ['?@ Lag :- why does it grow?', note('question', 'why does it grow?', true, 'Lag')],
  ['!  Reread   :-   chapter 3  ', note('action', 'chapter 3', false, 'Reread')],
  ['Título :-\nlínea uno', note('note', 'línea uno', false, 'Título')],
  ['A :- b -: c', note('note', 'b -: c', false, 'A')],
  ['A -: b :- c', note('note', 'b :- c', false, 'A')],
  ['- :- not a title', note('concept', ':- not a title')],
  ['- -: not a title', note('concept', '-: not a title')],
  [':- no title', note('note', ':- no title')],
  ['no title:- here', note('note', 'no title:- here')],
  ['no title :-here', note('note', 'no title :-here')],
  ['nice :-) day', note('note', 'nice :-) day')],
  ['Only a title :-', note('note', 'Only a title :-')],
  ['line one\nline two :- body', note('note', 'line one\nline two :- body')],
  ['- a :-: b', note('concept', 'a :-: b')],
  // Commands
  ['/notebook', { kind: 'command', command: 'notebook', args: '' }],
  ['/notebook new Designing Data-Intensive Apps', { kind: 'command', command: 'notebook', args: 'new Designing Data-Intensive Apps' }],
  ['/chapter 3', { kind: 'command', command: 'chapter', args: '3' }],
  ['/chapter done', { kind: 'command', command: 'chapter', args: 'done' }],
  ['/quiz pre', { kind: 'command', command: 'quiz', args: 'pre' }],
  ['/stop', { kind: 'command', command: 'stop', args: '' }],
  ['/close', { kind: 'command', command: 'close', args: '' }],
  ['/questions', { kind: 'command', command: 'questions', args: '' }],
  ['/Questions@CornelliusNotesBot', { kind: 'command', command: 'questions', args: '' }],
  ['/start', { kind: 'unknown_command', name: 'start' }],
  ['/usr/bin is a folder', note('note', '/usr/bin is a folder')],
  ['/ not a command', note('note', '/ not a command')],
];

for (const [input, expected] of cases) {
  test(`parse ${JSON.stringify(input)}`, () => {
    assert.deepEqual(parseMessage(input), expected);
  });
}
