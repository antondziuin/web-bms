import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');
const origin = 'https://example.test';
const root = origin + '/bms/';

function fixture({ status = 200, fails = false, saved = {} } = {}){
  const handlers = new Map(), entries = new Map(Object.entries(saved)), writes = [];
  const response = (status, body) => ({ status, body, ok: status >= 200 && status < 300,
    clone(){ return response(status, body); } });
  const network = response(status, 'network');
  const cache = {
    async match(request, { ignoreSearch = false } = {}){
      const url = new URL(typeof request === 'string' ? request : request.url, root);
      if (ignoreSearch) url.search = '';
      return entries.get(url.href);
    },
    async put(request, value){ writes.push(request.url); entries.set(request.url, value); },
  };
  runInNewContext(source, {
    self: { location: { origin, href: root + 'sw.js' }, addEventListener: (name, fn) => handlers.set(name, fn) },
    caches: { open: async () => cache },
    fetch: async () => { if (fails) throw new Error('offline'); return network; },
    URL, AbortController, setTimeout, clearTimeout,
  });
  const request = (path = '', { method = 'GET', mode = 'navigate' } = {}) => {
    let promise;
    handlers.get('fetch')({
      request: { url: new URL(path, root).href, method, mode },
      respondWith: result => { promise = result; },
    });
    return promise;
  };
  return { request, writes, entries, network };
}

const cached = { status: 200, body: 'last good shell' };
for (const status of [502, 503, 504]){
  test(`temporary HTTP ${status}: cached navigation and shell assets still load`, async () => {
    const f = fixture({ status, saved: { [root]: cached, [root + 'js/app.js']: cached } });
    assert.equal(await f.request(), cached);
    assert.equal(await f.request('js/app.js', { mode: 'cors' }), cached);
    assert.deepEqual(f.writes, []);
  });
}
test('temporary failure with no exact cached shell keeps the real HTTP response', async () => {
  const f = fixture({ status: 503, saved: { [root + 'js/app.js']: cached, [root + 'api']: cached } });
  assert.equal(await f.request(), f.network);
  assert.equal(await f.request('js/app.js?v=2', { mode: 'cors' }), f.network);
  assert.equal(await f.request('api', { mode: 'cors' }), f.network);
  assert.deepEqual(f.writes, []);
});
test('other HTTP errors are not masked by cached content', async () => {
  for (const status of [401, 403, 404, 429, 500]){
    const f = fixture({ status, saved: { [root]: cached } });
    assert.equal(await f.request(), f.network);
    assert.deepEqual(f.writes, []);
  }
});
test('fresh successful response wins and updates the cache', async () => {
  const f = fixture({ saved: { [root]: cached } });
  assert.equal(await f.request(), f.network);
  assert.deepEqual(f.writes, [root]);
  assert.equal(f.entries.get(root).body, 'network');
});
test('rejected network request still uses cached shell; missing non-navigation rejects', async () => {
  const f = fixture({ fails: true, saved: { [root + 'index.html']: cached } });
  assert.equal(await f.request(), cached);
  await assert.rejects(f.request('js/app.js', { mode: 'cors' }), /offline/);
});
test('non-GET and requests from another origin are not intercepted', () => {
  const f = fixture();
  assert.equal(f.request('', { method: 'POST' }), undefined);
  assert.equal(f.request('https://other.test/'), undefined);
});
