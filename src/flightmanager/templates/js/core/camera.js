// ── Camera geometry ───────────────────────────────────────────────────────────
//
// The one place the browser derives GSD, ground footprint and capture-limited
// speed from a drone profile. These formulas mirror DroneConfig.gsd_from_height
// / auto_speed in config.py; they existed inline in three different UI modules,
// which is how the auto-speed display managed to go stale without anyone
// noticing (form-controls held an empty stub of route-planner's renderer).
//
// Pure: takes a drone object from GET /api/drones plus numbers, touches no DOM.
// `drone` needs focal_length_mm, pixel_pitch_um, image_width_px,
// image_height_px and (for autoSpeedMs) min_capture_interval_s.

// Ground sample distance in cm/px at a given AGL height.
export function gsdCmFromHeight(drone, heightM) {
  if (!drone || !(heightM > 0)) return null;
  return heightM * drone.pixel_pitch_um / (drone.focal_length_mm * 10);
}

// Ground footprint of one frame in metres: `across` is the across-track edge
// (drives strip spacing / side overlap), `along` the along-track one (drives
// photo spacing / front overlap).
export function footprintM(drone, heightM) {
  if (!drone || !(heightM > 0)) return null;
  var pitchM = drone.pixel_pitch_um * 1e-6;
  var focalM = drone.focal_length_mm * 1e-3;
  return {
    across: heightM * drone.image_width_px * pitchM / focalM,
    along: heightM * drone.image_height_px * pitchM / focalM,
  };
}

// Maximum strip speed the camera can sustain (m/s): the along-track distance
// between triggers divided by the SD-card write interval. Lower altitude means
// a smaller footprint, so the drone has to slow down to hold the front overlap.
export function autoSpeedMs(drone, heightM, overlapFrontPct) {
  var fp = footprintM(drone, heightM);
  if (!fp || !drone.min_capture_interval_s) return null;
  return (1 - overlapFrontPct / 100) * fp.along / drone.min_capture_interval_s;
}
