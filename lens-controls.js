(function (root) {
  'use strict';

  // Optional camera controls. Never acquire a second stream, emulate zoom with
  // a crop, or make the camera/recorder wait for a lens adjustment to finish.
  const labels = { torch: '补光灯', zoom: '变焦', exposure: '曝光', focus: '点按对焦' };
  const auto = mode => mode === 'continuous' || mode === 'single-shot';
  const live = track => track?.kind === 'video' && track.readyState === 'live';
  const validUnit = n => Number.isFinite(n) && n >= 0 && n <= 1;

  // The preview is centered with object-fit: contain. Its CSS box may itself
  // extend past the screen in fill mode or letterbox the source after rotation.
  function framePoint(clientX, clientY, video, mirrored = false) {
    if (!video?.videoWidth || !video.videoHeight || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    const rect = video.getBoundingClientRect();
    const ratio = video.videoWidth / video.videoHeight;
    const width = Math.min(rect.width, rect.height * ratio);
    const height = Math.min(rect.height, rect.width / ratio);
    if (!(width > 0 && height > 0)) return null;
    const x = (clientX - rect.left - (rect.width - width) / 2) / width;
    const y = (clientY - rect.top - (rect.height - height) / 2) / height;
    return validUnit(x) && validUnit(y) ? { x: mirrored ? 1 - x : x, y } : null;
  }

  function snap(range, value) {
    const { min, max, step } = range;
    const steps = Math.min(Math.floor((max - min) / step + 1e-6),
      Math.max(0, Math.round((value - min) / step)));
    return Math.min(max, Math.max(min, Number((min + step * steps).toFixed(6))));
  }

  function range(capability, value, fallbackStep) {
    const { min, max, step } = capability || {};
    if (![min, max, value].every(Number.isFinite) || max <= min || value < min || value > max) return null;
    const increment = step == null || step === 0 ? Math.min(fallbackStep, max - min) : step;
    if (!Number.isFinite(increment) || increment < 1e-6 || increment > max - min + 1e-6) return null;
    return { min, max, step: increment, value };
  }

  function describe(session) {
    const result = { torch: null, zoom: null, focus: false, exposure: null, busy: false };
    if (!session || !live(session.track)) return result;
    const { caps, settings, disabled } = session;
    result.busy = !!session.cancel;
    // Both legacy boolean and newer sequence<boolean> torch capabilities exist.
    const toggles = caps.torch === true || (Array.isArray(caps.torch) &&
      caps.torch.includes(true) && caps.torch.includes(false));
    if (!disabled.has('torch') && toggles && typeof settings.torch === 'boolean') {
      result.torch = { on: settings.torch };
    }
    if (!disabled.has('zoom')) {
      const zoom = range(caps.zoom, settings.zoom, 0.1);
      if (zoom && zoom.min > 0) {
        const presets = [snap(zoom, 1), snap(zoom, 2)];
        // Some webcams report absolute motor positions instead of multipliers.
        if (presets[0] < presets[1]) result.zoom = { ...zoom, presets };
      }
    }
    if (!disabled.has('exposure') && (auto(settings.exposureMode) ||
        (settings.exposureMode == null && !caps.exposureMode))) {
      result.exposure = range(caps.exposureCompensation, settings.exposureCompensation, 0.5);
    }
    // Global getSupportedConstraints() only says the browser understands
    // pointsOfInterest. Require evidence from this particular camera, too.
    result.focus = !disabled.has('focus') && caps.pointsOfInterest !== false && auto(settings.focusMode) &&
      Array.isArray(caps.focusMode) && caps.focusMode.includes(settings.focusMode) &&
      (Array.isArray(settings.pointsOfInterest) || caps.pointsOfInterest === true);
    return result;
  }

  // applyConstraints replaces previously applied constraints. Keep lens controls
  // together and retain the original frame-rate/size constraints even when a
  // browser only echoes its most recent ImageCapture group in getConstraints().
  function baseConstraints(track) {
    const { advanced = [], ...base } = track.getConstraints?.() || {};
    const removeLens = part => {
      const rest = { ...part };
      for (const key of ['torch', 'zoom', 'exposureCompensation', 'focusMode', 'pointsOfInterest']) delete rest[key];
      return rest;
    };
    return { ...removeLens(base), advanced: advanced.map(removeLens).filter(group => Object.keys(group).length) };
  }

  function constraints(session, adjustment) {
    const base = session.base;
    const lens = { ...session.applied, ...adjustment };
    return session.imageOnly ? { advanced: [lens] } : { ...base, advanced: [lens, ...base.advanced] };
  }

  function releaseLight(session) {
    if (!session.lightRequested || !live(session.track)) return;
    try {
      // Best effort only. The camera owner also stops the track on release.
      Promise.resolve(session.track.applyConstraints(constraints(session, { torch: false }))).catch(() => {});
    } catch (_) { /* Never delay release to wait for a hardware response. */ }
  }

  function matches(settings, patch) {
    if ('pointsOfInterest' in patch) {
      const point = settings.pointsOfInterest?.[0], goal = patch.pointsOfInterest[0];
      return settings.focusMode === patch.focusMode && validUnit(point?.x) && validUnit(point.y) &&
        Math.abs(point.x - goal.x) < 0.01 && Math.abs(point.y - goal.y) < 0.01;
    }
    const key = Object.keys(patch)[0];
    return key === 'torch' ? settings.torch === patch.torch :
      Number.isFinite(settings[key]) && Math.abs(settings[key] - patch[key]) < 1e-4;
  }

  function refresh(session) {
    const settings = session.track.getSettings() || {};
    session.settings = settings;
    // The OS can remove a setting independently (e.g. thermal torch cutoff).
    // Never send a stale setting back as part of an unrelated adjustment.
    for (const key of ['torch', 'zoom', 'exposureCompensation']) {
      if (key in session.applied && !matches(settings, { [key]: session.applied[key] })) {
        delete session.applied[key];
      }
    }
    if (session.applied.pointsOfInterest && !matches(settings, session.applied)) {
      delete session.applied.focusMode;
      delete session.applied.pointsOfInterest;
    }
  }

  function create({ onChange, onNotice } = {}) {
    let current = null;
    const state = () => describe(current);
    function emit() {
      try { onChange?.(state()); } catch (_) { /* An optional UI cannot block camera ownership. */ }
    }
    function notice(text) {
      try { onNotice?.(text); } catch (_) { /* Optional feedback. */ }
    }

    function detach() {
      const session = current;
      if (!session) return;
      current = null;
      try { session.track.removeEventListener?.('ended', session.ended); } catch (_) { /* Revoked track. */ }
      session.cancel?.();
      releaseLight(session);
      emit();
    }

    function attach(track) {
      detach();
      try {
        if (live(track) && typeof track.applyConstraints === 'function') {
          const session = {
            track, caps: track.getCapabilities(), settings: track.getSettings(),
            applied: {}, disabled: new Set(), ended: () => { if (current === session) detach(); },
          };
          const initial = describe(session);
          if (initial.torch || initial.zoom || initial.focus || initial.exposure) {
            session.lightRequested = initial.torch?.on;
            session.base = baseConstraints(track);
            track.addEventListener?.('ended', session.ended);
            current = session;
          }
        }
      } catch (_) { /* Some browsers deny access even to capability queries. */ }
      emit();
    }

    async function change(name, makePatch) {
      const session = current;
      const available = state()[name];
      if (!available || session.cancel || session.track.muted || session.track.enabled === false || root.document?.hidden) return false;
      const patch = makePatch(available);
      if (!patch) return false;
      let deadline, timer, timedOut = false;
      const cancelled = new Promise(resolve => {
        session.cancel = () => resolve(false);
        deadline = setTimeout(() => { timedOut = true; resolve(false); }, 1800);
      });
      const active = () => current === session && live(session.track) && !timedOut && !root.document?.hidden;
      async function apply() {
        if (!active()) return false;
        refresh(session);
        if (!describe(session)[name]) return false;
        if (name !== 'focus' && matches(session.settings, patch)) return true;
        if (patch.torch) session.lightRequested = true;
        try {
          await session.track.applyConstraints(constraints(session, patch));
        } catch (error) {
          // Older Chromium isolates ImageCapture from normal video constraints.
          // Only that explicit incompatibility warrants a second request.
          if (session.imageOnly || !active() || !/mixing imagecapture and non-imagecapture/i.test(error?.message)) throw error;
          session.imageOnly = true;
          await session.track.applyConstraints(constraints(session, patch));
        }
        if (!active()) {
          releaseLight(session);
          return false;
        }
        refresh(session);
        // Some drivers resolve applyConstraints before the setting is observable.
        if (!matches(session.settings, patch)) {
          await Promise.race([new Promise(resolve => { timer = setTimeout(resolve, 180); }), cancelled]);
          if (!active()) return false;
          refresh(session);
        }
        return matches(session.settings, patch);
      }
      emit();
      let success = false;
      try {
        success = await Promise.race([apply(), cancelled]);
      } catch (_) { /* Unsupported or denied hardware controls are non-fatal. */ }
      finally {
        clearTimeout(deadline);
        clearTimeout(timer);
        session.cancel = null;
      }
      if (current !== session) return false;
      if (!live(session.track) || root.document?.hidden) { detach(); return false; }
      if (success) {
        Object.assign(session.applied, patch);
        if (name === 'torch') session.lightRequested = patch.torch;
      } else {
        // Avoid repeating ignored settings on every tap. A hung operation can
        // still complete later, so don't race it with controls on this track.
        if (timedOut) session.disabled = new Set(Object.keys(labels));
        else session.disabled.add(name);
        if (name === 'torch' || timedOut) {
          releaseLight(session);
          delete session.applied.torch;
        }
        notice(name === 'torch' || (timedOut && session.lightRequested)
          ? '补光灯状态未确认，请检查灯光，必要时切换镜头'
          : labels[name] + '调节未确认，请检查画面');
      }
      emit();
      return success;
    }

    return Object.freeze({
      state, attach, detach, framePoint,
      toggleTorch: () => change('torch', torch => ({ torch: !torch.on })),
      setZoom: value => change('zoom', zoom => Number.isFinite(value) ? { zoom: snap(zoom, value) } : null),
      setExposure: value => change('exposure', ev => Number.isFinite(value) ? { exposureCompensation: snap(ev, value) } : null),
      focusAt: (x, y) => change('focus', () => validUnit(x) && validUnit(y)
        ? { focusMode: current.settings.focusMode, pointsOfInterest: [{ x, y }] } : null),
    });
  }

  root.LensControls = Object.freeze({ create });
})(typeof window === 'undefined' ? globalThis : window);
