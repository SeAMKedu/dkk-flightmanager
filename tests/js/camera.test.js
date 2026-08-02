// core/camera.js — GSD, ground footprint and capture-limited speed.
//
// These mirror DroneConfig.gsd_from_height / auto_speed in config.py, so the
// expected values below are cross-checked against the Python side rather than
// re-derived from the same JS they are testing.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { gsdCmFromHeight, footprintM, autoSpeedMs }
  from '../../src/flightmanager/templates/js/core/camera.js';

// Real profiles from drones.toml.
const M3M = {
  name: 'm3m', focal_length_mm: 12.3, pixel_pitch_um: 3.3,
  image_width_px: 5280, image_height_px: 3956, min_capture_interval_s: 2.38,
};
const M3M_MS = {
  name: 'm3m-ms', focal_length_mm: 7.06, pixel_pitch_um: 3.02,
  image_width_px: 2592, image_height_px: 1944, min_capture_interval_s: 1.868,
};

describe('gsdCmFromHeight', () => {
  test('matches the documented M3M-MS figure at 100 m', () => {
    // config.py: gsd = h * pitch_um / (focal_mm * 10)
    assert.ok(Math.abs(gsdCmFromHeight(M3M_MS, 100) - 4.278) < 0.01);
  });

  test('the RGB sensor is finer than the MS one at the same height', () => {
    assert.ok(gsdCmFromHeight(M3M, 100) < gsdCmFromHeight(M3M_MS, 100));
  });

  test('scales linearly with height', () => {
    assert.ok(Math.abs(gsdCmFromHeight(M3M, 120) - 2 * gsdCmFromHeight(M3M, 60)) < 1e-9);
  });

  test('returns null rather than NaN for unusable input', () => {
    assert.equal(gsdCmFromHeight(null, 60), null);
    assert.equal(gsdCmFromHeight(M3M, 0), null);
    assert.equal(gsdCmFromHeight(M3M, NaN), null);
    assert.equal(gsdCmFromHeight(M3M, -10), null);
  });
});

describe('footprintM', () => {
  test('across-track is the wide edge', () => {
    const fp = footprintM(M3M, 100);
    assert.ok(fp.across > fp.along, `${fp.across} should exceed ${fp.along}`);
  });

  test('M3M-MS along-track at 100 m is ~83 m', () => {
    // drones.toml back-calculates the MS capture interval from 83.1 m at 100 m.
    assert.ok(Math.abs(footprintM(M3M_MS, 100).along - 83.1) < 0.5);
  });

  test('half the across-track footprint is the camera reach past a strip', () => {
    // The number the auto-height reasoning depends on: ~42 m at 60 m for M3M,
    // which is less than the 60 m A2 keep-out, hence monotone coverage loss.
    assert.ok(Math.abs(footprintM(M3M, 60).across / 2 - 42.5) < 0.5);
  });

  test('scales linearly with height', () => {
    const a = footprintM(M3M, 50), b = footprintM(M3M, 100);
    assert.ok(Math.abs(b.across - 2 * a.across) < 1e-9);
  });

  test('returns null for unusable input', () => {
    assert.equal(footprintM(undefined, 60), null);
    assert.equal(footprintM(M3M, 0), null);
  });
});

describe('autoSpeedMs', () => {
  test('reproduces the calibration point: M3M 100 m @80% front = 8.9 m/s', () => {
    // drones.toml derives min_capture_interval_s from exactly this observation
    // of DJI Pilot 2, so it is a real cross-check, not a tautology.
    assert.ok(Math.abs(autoSpeedMs(M3M, 100, 80) - 8.9) < 0.05);
  });

  test('lower altitude forces a slower strip speed', () => {
    assert.ok(autoSpeedMs(M3M, 40, 80) < autoSpeedMs(M3M, 100, 80));
  });

  test('more front overlap forces a slower strip speed', () => {
    assert.ok(autoSpeedMs(M3M, 100, 90) < autoSpeedMs(M3M, 100, 70));
  });

  test('90% overlap is half the speed of 80%', () => {
    const a = autoSpeedMs(M3M, 100, 80), b = autoSpeedMs(M3M, 100, 90);
    assert.ok(Math.abs(a / b - 2) < 1e-9);
  });

  test('100% overlap means the drone cannot move', () => {
    assert.equal(autoSpeedMs(M3M, 100, 100), 0);
  });

  test('returns null without a drone or a usable height', () => {
    assert.equal(autoSpeedMs(null, 100, 80), null);
    assert.equal(autoSpeedMs(M3M, 0, 80), null);
  });
});
