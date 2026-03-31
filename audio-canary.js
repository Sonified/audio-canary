/**
 * AudioCanary - Resilient Web Audio that never dies.
 *
 * Wraps AudioContext with a four-layer defense against audio system failures:
 *   1. Canary    - HTMLAudioElement.play() probe before AudioContext creation
 *   2. Watchdog  - currentTime stall detection after creation
 *   3. Revive    - dead context resume() polling
 *   4. Rebind    - setSinkId('') on device change (Chrome/Edge)
 *
 * Usage:
 *   const canary = new AudioCanary();
 *   const ctx = await canary.getContext();
 *   canary.on('device-lost', () => showToast('Audio gone'));
 *   canary.on('device-recovered', (ctx) => resume(ctx));
 *
 * @license MIT
 * @author Robert Alexander
 * @see https://github.com/Sonified/audio-canary
 */

// Minimal silent WAV: 44-byte header, no samples, no audible output
const SILENT_WAV =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';

/**
 * Standalone canary check. Returns true if the audio output pipeline responds,
 * false if it hangs (system wedged).
 */
export async function isAudioPipelineAlive(timeoutMs = 200) {
  const silence = new Audio(SILENT_WAV);
  silence.volume = 0;

  const alive = await Promise.race([
    silence
      .play()
      .then(() => {
        silence.pause();
        silence.remove();
        return true;
      }),
    new Promise((r) => setTimeout(() => r(false), timeoutMs)),
  ]).catch(() => {
    // Rejection (e.g. NotAllowedError from autoplay policy) means the browser
    // responded quickly. A wedged system hangs instead of rejecting.
    return true;
  });

  return alive;
}

export class AudioCanary {
  /**
   * @param {object} [options]
   * @param {number} [options.canaryTimeout=200]       ms to wait for canary probe
   * @param {number} [options.watchdogInterval=1000]    ms between currentTime polls
   * @param {number} [options.stallThreshold=3]         stalled polls before declaring dead
   * @param {number} [options.recoveryInterval=500]     ms between recovery polls
   */
  constructor(options = {}) {
    this.options = {
      canaryTimeout: 200,
      watchdogInterval: 1000,
      stallThreshold: 3,
      recoveryInterval: 500,
      ...options,
    };

    this._ctx = null;
    this._deadCtx = null;
    this._watchdogTimer = null;
    this._recoveryTimer = null;
    this._deviceChangeHandler = null;
    this._listeners = {};
    this._lastTime = -1;
    this._stallCount = 0;
  }

  /** The current AudioContext (may be null if not yet created or dead). */
  get context() {
    return this._ctx;
  }

  /** Current status: 'idle' | 'alive' | 'dead' | 'recovering' */
  get status() {
    if (this._recoveryTimer) return 'recovering';
    if (this._deadCtx) return 'dead';
    if (this._ctx) return 'alive';
    return 'idle';
  }

  /**
   * Get a resilient AudioContext. Runs the canary check first. If the audio
   * pipeline is wedged, polls for recovery and resolves when it comes back.
   *
   * @returns {Promise<AudioContext>}
   */
  async getContext() {
    // Already have a live context
    if (this._ctx && this._ctx.state !== 'closed') {
      return this._ctx;
    }

    // Canary check
    this._emit('canary-start');
    const ok = await isAudioPipelineAlive(this.options.canaryTimeout);

    if (!ok) {
      this._emit('canary-blocked');
      // Wait for recovery
      return new Promise((resolve) => {
        this._startRecoveryPoll(() => {
          this.getContext().then(resolve);
        });
      });
    }

    this._emit('canary-ok');

    // Safe to create
    this._ctx = new AudioContext();
    this._startWatchdog();
    this._bindDeviceChange();

    // Handle suspended state (autoplay policy)
    if (this._ctx.state === 'suspended') {
      await this._ctx.resume();
    }

    this._emit('context-created', this._ctx);
    return this._ctx;
  }

  /**
   * Subscribe to events.
   * Events: canary-start, canary-ok, canary-blocked, context-created,
   *         device-lost, device-recovered, watchdog-stall, recovery-attempt
   */
  on(event, fn) {
    (this._listeners[event] ??= []).push(fn);
    return this;
  }

  off(event, fn) {
    const list = this._listeners[event];
    if (list) this._listeners[event] = list.filter((f) => f !== fn);
    return this;
  }

  /** Tear down everything. */
  destroy() {
    this._stopWatchdog();
    this._stopRecoveryPoll();
    this._unbindDeviceChange();
    if (this._ctx && this._ctx.state !== 'closed') {
      // Only close if context is healthy. Never close a dead/stalled context.
      try {
        this._ctx.close();
      } catch (_) {}
    }
    this._ctx = null;
    this._deadCtx = null;
    this._listeners = {};
  }

  // ---- internal ----

  _emit(event, ...args) {
    for (const fn of this._listeners[event] ?? []) {
      try {
        fn(...args);
      } catch (_) {}
    }
  }

  // Layer 2: Watchdog
  _startWatchdog() {
    this._stopWatchdog();
    this._lastTime = -1;
    this._stallCount = 0;

    this._watchdogTimer = setInterval(() => {
      if (!this._ctx) return;

      const t = this._ctx.currentTime;

      if (this._lastTime >= 0 && t === this._lastTime) {
        this._stallCount++;
        this._emit('watchdog-stall', this._stallCount);

        if (this._stallCount >= this.options.stallThreshold) {
          // Context is dead. Do NOT call .close() -- can crash coreaudiod.
          this._deadCtx = this._ctx;
          this._ctx = null;
          this._stopWatchdog();
          this._emit('device-lost', this._deadCtx);
          this._startRecoveryPoll();
        }
      } else {
        this._stallCount = 0;
      }

      this._lastTime = t;
    }, this.options.watchdogInterval);
  }

  _stopWatchdog() {
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  // Layer 3: Dead context revive
  _startRecoveryPoll(onRecovered) {
    this._stopRecoveryPoll();

    this._recoveryTimer = setInterval(async () => {
      this._emit('recovery-attempt');

      // Try reviving dead context first
      if (this._deadCtx) {
        try {
          const before = this._deadCtx.currentTime;
          await this._deadCtx.resume();
          // Give it a moment to advance
          await new Promise((r) => setTimeout(r, 100));
          if (this._deadCtx.currentTime > before) {
            // It's alive!
            this._ctx = this._deadCtx;
            this._deadCtx = null;
            this._stopRecoveryPoll();
            this._startWatchdog();
            this._emit('device-recovered', this._ctx);
            if (onRecovered) onRecovered();
            return;
          }
        } catch (_) {}
      }

      // Canary check for fresh context creation
      const ok = await isAudioPipelineAlive(
        this.options.canaryTimeout * 2.5
      );
      if (ok) {
        // Pipeline is back -- if we have a dead context that didn't revive,
        // abandon it and create fresh
        this._deadCtx = null;
        this._stopRecoveryPoll();
        try {
          this._ctx = new AudioContext();
          this._startWatchdog();
          this._bindDeviceChange();
          if (this._ctx.state === 'suspended') await this._ctx.resume();
          this._emit('device-recovered', this._ctx);
          if (onRecovered) onRecovered();
        } catch (_) {
          // Context creation failed even though canary passed -- keep polling
          this._startRecoveryPoll(onRecovered);
        }
      }
    }, this.options.recoveryInterval);
  }

  _stopRecoveryPoll() {
    if (this._recoveryTimer) {
      clearInterval(this._recoveryTimer);
      this._recoveryTimer = null;
    }
  }

  // Layer 4: setSinkId rebind on device change
  _bindDeviceChange() {
    this._unbindDeviceChange();

    if (typeof navigator === 'undefined' || !navigator.mediaDevices) return;

    this._deviceChangeHandler = async () => {
      if (!this._ctx || this._ctx.state === 'closed') return;

      // Chrome/Edge: force rebind to current default output
      if (this._ctx.setSinkId) {
        try {
          await this._ctx.setSinkId('');
        } catch (_) {}
      }

      // Suspend/resume cycle to pick up new device
      if (this._ctx.state === 'running') {
        try {
          await this._ctx.suspend();
          await this._ctx.resume();
        } catch (_) {}
      }
    };

    navigator.mediaDevices.addEventListener(
      'devicechange',
      this._deviceChangeHandler
    );
  }

  _unbindDeviceChange() {
    if (this._deviceChangeHandler && navigator?.mediaDevices) {
      navigator.mediaDevices.removeEventListener(
        'devicechange',
        this._deviceChangeHandler
      );
      this._deviceChangeHandler = null;
    }
  }
}

export default AudioCanary;
