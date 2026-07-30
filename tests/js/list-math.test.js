// Flight-order and selection math for the jobs panel.
//
// These functions decide what order jobs are flown in and which jobs a gesture
// covers. A wrong index here does not throw — it silently reorders a route or
// selects the wrong parcels, which is why they are worth pinning down.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { reorderBlock, rangeSpan, greedyTSP, greedyTSPContinue }
  from '../../src/flightmanager/templates/js/jobs/list-math.js';

const ORDER = ['a', 'b', 'c', 'd', 'e'];

describe('reorderBlock', () => {
  test('moves a single job down, dropping after the target', () => {
    assert.deepEqual(reorderBlock(ORDER, ['a'], 'd', 'after'),
      ['b', 'c', 'd', 'a', 'e']);
  });

  test('moves a single job up, dropping before the target', () => {
    assert.deepEqual(reorderBlock(ORDER, ['e'], 'b', 'before'),
      ['a', 'e', 'b', 'c', 'd']);
  });

  test("'before' and 'after' on the same target land on either side of it", () => {
    assert.deepEqual(reorderBlock(ORDER, ['a'], 'c', 'before'), ['b', 'a', 'c', 'd', 'e']);
    assert.deepEqual(reorderBlock(ORDER, ['a'], 'c', 'after'),  ['b', 'c', 'a', 'd', 'e']);
  });

  test('keeps a contiguous block together and in order', () => {
    assert.deepEqual(reorderBlock(ORDER, ['b', 'c'], 'e', 'after'),
      ['a', 'd', 'e', 'b', 'c']);
  });

  test('makes a non-contiguous selection contiguous at the drop point', () => {
    // a and d are picked out of the middle; they land together, a before d
    // because that is their relative order in the source list.
    assert.deepEqual(reorderBlock(ORDER, ['a', 'd'], 'b', 'after'),
      ['b', 'a', 'd', 'c', 'e']);
  });

  test('ignores the order the drag paths arrive in', () => {
    assert.deepEqual(reorderBlock(ORDER, ['d', 'a'], 'b', 'after'),
      reorderBlock(ORDER, ['a', 'd'], 'b', 'after'));
  });

  test('no target = dropped on the folder body = appended to the route end', () => {
    assert.deepEqual(reorderBlock(ORDER, ['a', 'b'], null, 'after'),
      ['c', 'd', 'e', 'a', 'b']);
  });

  test('dropping a block onto one of its own members is a no-op', () => {
    assert.equal(reorderBlock(ORDER, ['b', 'c'], 'c', 'after'), null);
  });

  test('unknown target bails instead of appending somewhere arbitrary', () => {
    assert.equal(reorderBlock(ORDER, ['a'], 'zzz', 'after'), null);
  });

  test('empty drag payload bails', () => {
    assert.equal(reorderBlock(ORDER, [], 'c', 'after'), null);
    assert.equal(reorderBlock(ORDER, null, 'c', 'after'), null);
  });

  test('never drops or duplicates a job', () => {
    const out = reorderBlock(ORDER, ['a', 'c'], 'e', 'before');
    assert.equal(out.length, ORDER.length);
    assert.deepEqual([...out].sort(), [...ORDER].sort());
  });

  test('does not mutate the input order', () => {
    const input = ORDER.slice();
    reorderBlock(input, ['a'], 'd', 'after');
    assert.deepEqual(input, ORDER);
  });

  test('a job outside the order leaves the list unchanged', () => {
    // Guards the cross-folder drag case: the payload is not in this folder's
    // order, so nothing should move.
    assert.deepEqual(reorderBlock(ORDER, ['zzz'], 'c', 'after'), ORDER);
  });
});

describe('rangeSpan', () => {
  const items = ORDER.map(p => ({ path: p }));
  const paths = span => span.map(x => x.path);

  test('spans forward from the anchor', () => {
    assert.deepEqual(paths(rangeSpan(items, 'b', 'd')), ['b', 'c', 'd']);
  });

  test('spans backward from the anchor', () => {
    assert.deepEqual(paths(rangeSpan(items, 'd', 'b')), ['b', 'c', 'd']);
  });

  test('anchor === target selects just that job', () => {
    assert.deepEqual(paths(rangeSpan(items, 'c', 'c')), ['c']);
  });

  test('covers the whole list end to end', () => {
    assert.deepEqual(paths(rangeSpan(items, 'a', 'e')), ORDER);
  });

  test('no anchor yet returns null so the caller falls back to a single select', () => {
    assert.equal(rangeSpan(items, null, 'c'), null);
  });

  test('anchor scrolled out of the visible list returns null', () => {
    // The anchor was in a folder the user has since collapsed.
    assert.equal(rangeSpan(items, 'gone', 'c'), null);
  });

  test('unknown target returns null', () => {
    assert.equal(rangeSpan(items, 'a', 'gone'), null);
  });
});

describe('greedyTSP', () => {
  // A rough west-to-east line near Seinäjoki, deliberately shuffled.
  const pts = [
    { path: 'mid',   lat: 62.79, lng: 22.86 },
    { path: 'far',   lat: 62.79, lng: 22.92 },
    { path: 'north', lat: 62.83, lng: 22.84 },
    { path: 'near',  lat: 62.79, lng: 22.84 },
  ];

  test('starts at the northernmost point', () => {
    assert.equal(greedyTSP(pts)[0].path, 'north');
  });

  test('then walks nearest-neighbour', () => {
    assert.deepEqual(greedyTSP(pts).map(p => p.path), ['north', 'near', 'mid', 'far']);
  });

  test('visits every point exactly once', () => {
    const out = greedyTSP(pts);
    assert.equal(out.length, pts.length);
    assert.equal(new Set(out.map(p => p.path)).size, pts.length);
  });

  test('is stable regardless of input order', () => {
    const shuffled = [pts[2], pts[0], pts[3], pts[1]];
    assert.deepEqual(greedyTSP(shuffled).map(p => p.path), greedyTSP(pts).map(p => p.path));
  });

  test('ties on latitude break to the westernmost', () => {
    const tied = [
      { path: 'east', lat: 62.80, lng: 22.90 },
      { path: 'west', lat: 62.80, lng: 22.80 },
    ];
    assert.equal(greedyTSP(tied)[0].path, 'west');
  });

  test('handles empty and single-point input', () => {
    assert.deepEqual(greedyTSP([]), []);
    assert.deepEqual(greedyTSP([pts[0]]).map(p => p.path), ['mid']);
  });

  test('does not mutate its input', () => {
    const input = pts.slice();
    greedyTSP(input);
    assert.deepEqual(input.map(p => p.path), pts.map(p => p.path));
  });
});

describe('greedyTSPContinue', () => {
  const pts = [
    { path: 'far',  lat: 62.79, lng: 22.95 },
    { path: 'near', lat: 62.79, lng: 22.85 },
  ];

  test('starts from whichever point is nearest the anchor, not the northernmost', () => {
    assert.deepEqual(greedyTSPContinue(pts, 62.79, 22.84).map(p => p.path), ['near', 'far']);
    // Anchor on the far side flips the order — proof the anchor is really used.
    assert.deepEqual(greedyTSPContinue(pts, 62.79, 23.10).map(p => p.path), ['far', 'near']);
  });

  test('visits every point exactly once', () => {
    const out = greedyTSPContinue(pts, 62.79, 22.84);
    assert.equal(new Set(out.map(p => p.path)).size, pts.length);
  });

  test('empty input yields an empty route', () => {
    assert.deepEqual(greedyTSPContinue([], 62.79, 22.84), []);
  });
});
