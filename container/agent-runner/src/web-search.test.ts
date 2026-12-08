import { expect, test } from 'bun:test';
import { codexWebSearchArgs, selectWebSearchServers } from './web-search.js';

test('off disables native search and omits the optional Tavily server', () => {
  expect(codexWebSearchArgs('off')).toEqual(['-c', 'web_search="disabled"']);
  expect(selectWebSearchServers({ tavily: 't', other: 'o' }, 'off')).toEqual({ other: 'o' });
});

test('provider preserves native defaults and omits Tavily', () => {
  expect(codexWebSearchArgs('provider')).toEqual([]);
  expect(selectWebSearchServers({ tavily: 't', other: 'o' }, 'provider')).toEqual({ other: 'o' });
});

test('Tavily mode disables native search without installing missing servers', () => {
  expect(codexWebSearchArgs('nanoclaw')).toEqual(['-c', 'web_search="disabled"']);
  expect(selectWebSearchServers({ tavily: 't' }, 'nanoclaw')).toEqual({ tavily: 't' });
  expect(selectWebSearchServers({}, 'nanoclaw')).toEqual({});
  expect(selectWebSearchServers({ tavily: 't' }, undefined)).toEqual({ tavily: 't' });
});
