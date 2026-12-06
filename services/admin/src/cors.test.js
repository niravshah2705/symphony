'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCorsMiddleware, parseOrigins } = require('./cors');

function capture() {
  const headers = {};
  return {
    headers,
    res: {
      set(k, v) { headers[k] = v; return this; },
      status(s) { this.statusCode = s; return this; },
      end() { this.ended = true; return this; },
    },
  };
}

test('parseOrigins trims entries and strips trailing slashes', () => {
  assert.deepEqual(parseOrigins('https://a.com/, https://b.com ,,'), ['https://a.com', 'https://b.com']);
});

test('allowlisted origin is reflected; unlisted origin gets no CORS headers', () => {
  const mw = createCorsMiddleware(['https://admin.archagentix.com']);
  const good = capture();
  let nexted = 0;
  mw({ method: 'GET', get: () => 'https://admin.archagentix.com' }, good.res, () => { nexted += 1; });
  assert.equal(good.headers['Access-Control-Allow-Origin'], 'https://admin.archagentix.com');
  assert.equal(good.headers.Vary, 'Origin');
  assert.equal(nexted, 1);

  const bad = capture();
  mw({ method: 'GET', get: () => 'https://evil.example' }, bad.res, () => { nexted += 1; });
  assert.equal(nexted, 2);
  assert.equal(bad.headers['Access-Control-Allow-Origin'], undefined);
});

test('preflight answers 204 for listed and unlisted origins alike', () => {
  const mw = createCorsMiddleware(['https://admin.archagentix.com']);
  for (const origin of ['https://admin.archagentix.com', 'https://evil.example', '']) {
    const c = capture();
    let nexted = 0;
    mw({ method: 'OPTIONS', get: () => origin }, c.res, () => { nexted += 1; });
    assert.equal(nexted, 0, 'preflight never reaches the router');
    assert.equal(c.res.statusCode, 204);
  }
});
