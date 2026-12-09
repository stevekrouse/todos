import assert from 'node:assert/strict';
import test from 'node:test';
import {urlRanges} from '../todos/url-ranges.mjs';

test('wrapping a web address in prose preserves its destination and original text boundaries', () => {
  const addresses = [
    'https://example.org/route',
    'https://example.org/wiki/Route_(map)',
    'https://example.org/array[key]',
    'https://example.org/search?a=yes&b=no#result',
    'http://[2001:db8::1]',
    'www.example.org/route',
  ];
  const wrappers = ['', '()', '[]', '{}', '“”', '‘’', '""', "''"];
  for (const address of addresses) for (const wrapper of wrappers) for (const ending of ['', '.']) {
    const prefix = '📌 See ' + (wrapper[0] || '');
    const suffix = (wrapper[1] || '') + ending + ' for details';
    const source = prefix + address + suffix;
    const href = new URL(address.startsWith('www.') ? 'https://' + address : address).href;
    assert.deepEqual([...urlRanges(source)], [{from:prefix.length, to:prefix.length + address.length, href}], source);
  }
});

test('quoted destinations preserve internal punctuation and neighboring links', () => {
  const first = 'https://example.org/O’Brien?q=really!';
  const second = 'https://example.org/array[0]';
  const source = '‘' + first + '’,[' + second + '].';
  assert.deepEqual([...urlRanges(source)].map(({from, to, href}) => [source.slice(from, to), href]),
    [first, second].map(url => [url, new URL(url).href]));
});
