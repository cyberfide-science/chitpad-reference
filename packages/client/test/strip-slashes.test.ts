// CodeQL js/polynomial-redos: the trailing-slash strip is linear and keeps the regex's behaviour.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripTrailingSlashes } from '../src/pad-port.ts';

test('stripTrailingSlashes keeps a URL with no trailing slash', () => {
  assert.equal(stripTrailingSlashes('https://w.example'), 'https://w.example');
  assert.equal(stripTrailingSlashes(''), '');
});

test('stripTrailingSlashes removes one or many trailing slashes', () => {
  assert.equal(stripTrailingSlashes('https://w.example/'), 'https://w.example');
  assert.equal(stripTrailingSlashes('https://w.example////'), 'https://w.example');
});

test('stripTrailingSlashes keeps slashes in the middle', () => {
  assert.equal(stripTrailingSlashes('https://w.example/a//b/'), 'https://w.example/a//b');
});

test('stripTrailingSlashes turns an all-slash string into the empty string', () => {
  assert.equal(stripTrailingSlashes('/'), '');
  assert.equal(stripTrailingSlashes('////'), '');
});

test('stripTrailingSlashes is linear on a very long run of slashes', () => {
  const input = `x${'/'.repeat(200000)}y${'/'.repeat(200000)}`;
  const started = Date.now();
  assert.equal(stripTrailingSlashes(input), `x${'/'.repeat(200000)}y`);
  assert.equal(stripTrailingSlashes('/'.repeat(200000)), '');
  assert.ok(Date.now() - started < 1000);
});
