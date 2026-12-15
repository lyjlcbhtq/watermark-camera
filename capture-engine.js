(function (root) {
  'use strict';

  // The long/short dimensions apply in either orientation. Existing users keep
  // the eco and hd identifiers. Nothing here mutates an active camera track.
  const profiles = Object.freeze({
    low:    Object.freeze({ width: 1280, height: 720,  fps: 15, bitrate: 1800000 }),
    eco:    Object.freeze({ width: 1280, height: 720,  fps: 24, bitrate: 2600000 }),
    hd:     Object.freeze({ width: 1920, height: 1080, fps: 24, bitrate: 6400000 }),
    smooth: Object.freeze({ width: 1920, height: 1080, fps: 30, bitrate: 7600000 }),
  });

  function constraints(profile, front, relaxed = false) {
    return {
      video: {
        facingMode: front ? 'user' : 'environment',
        width: { ideal: profile.width }, height: { ideal: profile.height },
        frameRate: relaxed ? { ideal: profile.fps } : { ideal: profile.fps, max: profile.fps },
      },
      audio: false,
    };
  }

  function outputSize(profile, width, height, video = true) {
    if (!(width > 0 && height > 0)) return { width: 2, height: 2 };
    // Some cameras supply a 4:3 or square source. Capping only the long edge
    // would composite up to 78% more pixels on every frame. Preserve all edges,
    // never upscale the source, and retain the original still-photo detail.
    const scale = Math.min(1, profile.width / Math.max(width, height),
      video ? Math.sqrt((profile.width * profile.height) / (width * height)) : 1);
    const even = n => Math.max(2, Math.floor(n * scale / 2) * 2);
    return { width: even(width), height: even(height) };
  }

  function videoBitrate(profile, size) {
    // Do not spend a full HD budget if the camera only supplies VGA. Retain
    // headroom for noisy, low-light road scenes and legible small lettering.
    const fraction = Math.min(1, (size.width * size.height) / (profile.width * profile.height));
    return Math.max(800000, Math.round(profile.bitrate * Math.sqrt(fraction) / 10000) * 10000);
  }

  function mimeCandidates(size, audio, recorder) {
    // The H.264 level must fit the actual macroblock count, including portrait.
    // Each preset stays at or below 30 fps.
    const blocks = Math.ceil(size.width / 16) * Math.ceil(size.height / 16);
    const level = blocks <= 3600 ? '1F' : blocks <= 8192 ? '28' : null;
    const types = ['video/mp4', audio ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8', 'video/webm'];
    if (level) types.unshift('video/mp4;codecs=avc1.42E0' + level + (audio ? ',mp4a.40.2' : ''));
    // The browser default is a useful last resort when isTypeSupported is
    // missing, stale or rejects an otherwise supported codec.
    return types.filter(type => {
      try { return recorder.isTypeSupported(type); } catch (_) { return false; }
    }).concat(null);
  }

  function createPacer(fps) {
    const step = 1000 / fps;
    // A 1 ms early buffer loses real camera frames at 24 Hz with ordinary
    // timestamp jitter. Keep a small phase allowance, never add it to the rate.
    const early = Math.min(8, step * 0.2);
    let next = -Infinity, previous = -Infinity, drawnAt = -Infinity;
    let lastMediaTime, lastPresented, fallbackFrame;
    let useClock = false;

    function reset(frame) {
      next = previous = drawnAt = -Infinity;
      lastMediaTime = lastPresented = undefined;
      fallbackFrame = frame;
      useClock = false;
    }

    function accept(now, metadata, readFallbackFrame) {
      const media = Number.isFinite(metadata?.mediaTime) ? metadata.mediaTime * 1000 : undefined;
      const presented = metadata?.presentedFrames;
      if (media !== undefined && media === lastMediaTime) {
        // A coarse/stuck media clock must not look like a frozen camera when
        // the browser explicitly reports newly presented frames.
        if (!(Number.isFinite(presented) && presented !== lastPresented)) return false;
        useClock = true;
      }
      lastMediaTime = media;
      lastPresented = presented;
      const time = useClock || media === undefined ? now : media;
      if (time < previous || time - previous > step * 3) {
        next = time;
        drawnAt = -Infinity;
      }
      previous = time;
      if (time + early < next || time - drawnAt < step / 2) return false;
      if (readFallbackFrame) {
        // An animation callback is not proof of a camera frame. Probe only
        // when a draw is due, and don't consume a slot until pixels advance.
        const frame = readFallbackFrame();
        if (frame === fallbackFrame) return false;
        fallbackFrame = frame;
      }
      drawnAt = time;
      // Retain fractional cadence for 25/30/60 Hz inputs. A delayed callback
      // is still a valid sample. Carry less than one interval of timing credit
      // and forbid bursts closer than half an interval, even after a long gap.
      next = Math.max(next + step, time + early);
      return true;
    }
    return { accept, reset };
  }

  root.CaptureEngine = Object.freeze({ profiles, constraints, outputSize, videoBitrate, mimeCandidates, createPacer });
})(typeof window === 'undefined' ? globalThis : window);
