// core/utils.js — the shared helpers every module builds on. haversineM in
// particular feeds route ordering, launch-site clustering and RTK distances,
// so an error here shows up as a slightly-wrong answer rather than a failure.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { escHtml, jobApiUrl, haversineM }
  from '../../src/flightmanager/templates/js/core/utils.js';

describe('haversineM', () => {
  test('one degree of latitude is ~111.19 km', () => {
    assert.ok(Math.abs(haversineM(62.0, 22.0, 63.0, 22.0) - 111195) < 50);
  });

  test('a point is zero metres from itself', () => {
    assert.equal(haversineM(62.79, 22.84, 62.79, 22.84), 0);
  });

  test('is symmetric', () => {
    const ab = haversineM(62.79, 22.84, 62.83, 22.92);
    const ba = haversineM(62.83, 22.92, 62.79, 22.84);
    assert.ok(Math.abs(ab - ba) < 1e-6);
  });

  test('longitude degrees shrink with latitude', () => {
    // At Finnish latitudes a degree of longitude is roughly half a degree of
    // latitude — the check that cos(lat) is actually applied.
    const lon = haversineM(62.79, 22.0, 62.79, 23.0);
    const lat = haversineM(62.79, 22.0, 63.79, 22.0);
    assert.ok(lon < lat * 0.55 && lon > lat * 0.4, `lon=${lon} lat=${lat}`);
  });

  test('a short local hop is metre-plausible', () => {
    // ~0.001 deg of latitude ≈ 111 m
    assert.ok(Math.abs(haversineM(62.790, 22.84, 62.791, 22.84) - 111) < 2);
  });
});

describe('jobApiUrl', () => {
  test('builds a root job URL', () => {
    assert.equal(jobApiUrl('my-job'), '/api/jobs/my-job');
  });

  test('keeps the folder separator unencoded so the path route matches', () => {
    assert.equal(jobApiUrl('my-folder/my-job'), '/api/jobs/my-folder/my-job');
  });

  test('encodes each segment', () => {
    assert.equal(jobApiUrl('folder with space/job#1'),
      '/api/jobs/folder%20with%20space/job%231');
  });

  test('appends a suffix', () => {
    assert.equal(jobApiUrl('dkk-sjoki/9750189416', '/move'),
      '/api/jobs/dkk-sjoki/9750189416/move');
  });

  test('handles Finnish characters in job names', () => {
    assert.equal(jobApiUrl('Kiuaskallio-ä'), '/api/jobs/Kiuaskallio-%C3%A4');
  });
});

describe('escHtml', () => {
  test('escapes the characters that break out of markup', () => {
    assert.equal(escHtml('<b>&"'), '&lt;b&gt;&amp;&quot;');
  });

  test('escapes the ampersand first so entities are not double-broken', () => {
    assert.equal(escHtml('&lt;'), '&amp;lt;');
  });

  test('neutralises a script tag in a job name', () => {
    assert.equal(escHtml('<script>alert(1)</script>'),
      '&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  test('coerces non-strings instead of throwing', () => {
    assert.equal(escHtml(42), '42');
    assert.equal(escHtml(null), 'null');
  });

  test('leaves ordinary text alone', () => {
    assert.equal(escHtml('dkk-sjoki 9750189416'), 'dkk-sjoki 9750189416');
  });
});
