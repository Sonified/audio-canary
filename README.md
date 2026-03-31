# AudioCanary

Resilient Web Audio that never dies.

`new AudioContext()` is synchronous. When the OS audio system is degraded (macOS `coreaudiod` wedged, device disconnected mid-session, driver crash), the constructor **blocks the main thread for 10-30+ seconds**. The page freezes. The browser offers to kill the tab. There is no timeout, no error, no way to cancel.

This affects every Web Audio application. Spotify, SoundCloud, and every other production app that uses `AudioContext` has this bug. The W3C spec [explicitly says](https://github.com/WebAudio/web-audio-api/issues/2567) detection is "not possible."

AudioCanary makes it possible.

## The trick

`HTMLAudioElement` (`new Audio()`) and `AudioContext` are two separate paths to audio output. `new Audio()` is instant (DOM element, no hardware). Its `.play()` method returns a Promise that routes through the same audio output pipeline as `AudioContext` -- but **asynchronously**.

```js
const silence = new Audio('data:audio/wav;base64,...');
silence.volume = 0;

// Race .play() against a timeout. If the audio system is wedged,
// .play() hangs. If it responds (resolve OR reject), the system is alive.
const alive = await Promise.race([
  silence.play().then(() => true),
  new Promise(r => setTimeout(() => r(false), 200))
]).catch(() => true); // rejection = system responded = alive
```

If `alive` is false, **do not create an AudioContext**. Poll until the system recovers.

The building blocks for this have existed since 2016. To our knowledge, this is the first documented use of `HTMLAudioElement.play()` as a non-blocking health probe for the audio output pipeline.

## Install

```bash
npm install audio-canary
```

Or just grab [audio-canary.js](audio-canary.js) -- it's a single ES module, zero dependencies.

## Usage

```js
import { AudioCanary } from 'audio-canary';

const canary = new AudioCanary();
const ctx = await canary.getContext();

// That's it. ctx is a real AudioContext, safe to use.
// If the audio system was wedged, getContext() waited for recovery.
// If the device dies later, the watchdog catches it.

canary.on('device-lost', () => {
  showToast('Audio device disconnected');
});

canary.on('device-recovered', (ctx) => {
  // Same or revived AudioContext -- rebuild your audio graph
  resumePlayback(ctx);
});
```

## What it does

Four layers of defense, all automatic:

### Layer 1: Canary (pre-creation)

Before calling `new AudioContext()`, probes the audio pipeline with `new Audio(silentWAV).play()`. If the system is wedged, the Promise hangs -- caught by a timeout, no main thread block. Polls until recovery, then proceeds.

### Layer 2: Watchdog (post-creation)

Polls `AudioContext.currentTime` every second. Chrome reports `state: "running"` even when the output device is gone and the clock has stopped. The watchdog catches this: after N stalled polls, it declares the context dead.

### Layer 3: Dead context revive

Does **not** call `.close()` on a dead context (this can crash `coreaudiod` on macOS -- see below). Instead, keeps the reference and polls with `deadCtx.resume()`. If `currentTime` starts advancing again, the context is alive -- reuse it without creating a new one.

### Layer 4: setSinkId rebind (Chrome/Edge)

On `devicechange`, calls `ctx.setSinkId('')` to force rebind to the current default output. Fixes Chrome's stale device binding (context created on device A, user switches to B, audio routes to ghost device A). Feature-detected, no-op on Safari/Firefox.

## API

### `new AudioCanary(options?)`

| Option | Default | Description |
|---|---|---|
| `canaryTimeout` | `200` | ms to wait for canary probe |
| `watchdogInterval` | `1000` | ms between `currentTime` polls |
| `stallThreshold` | `3` | stalled polls before declaring dead |
| `recoveryInterval` | `500` | ms between recovery polls |

### `canary.getContext(): Promise<AudioContext>`

Returns a healthy AudioContext. Runs the canary first. If the pipeline is wedged, waits for recovery before resolving.

### `canary.context`

The current AudioContext (or null).

### `canary.status`

`'idle'` | `'alive'` | `'dead'` | `'recovering'`

### `canary.on(event, callback)`

| Event | Payload | When |
|---|---|---|
| `canary-start` | -- | Canary probe begins |
| `canary-ok` | -- | Pipeline responded |
| `canary-blocked` | -- | Pipeline wedged (timeout) |
| `context-created` | `AudioContext` | Fresh context created |
| `watchdog-stall` | `stallCount` | `currentTime` not advancing |
| `device-lost` | `deadContext` | Watchdog triggered, context abandoned |
| `device-recovered` | `AudioContext` | Revived or new context ready |
| `recovery-attempt` | -- | Each recovery poll tick |

### `canary.destroy()`

Tears down everything. Only calls `.close()` on healthy contexts.

### `isAudioPipelineAlive(timeoutMs?): Promise<boolean>`

Standalone canary check. Use this if you don't need the full class.

```js
import { isAudioPipelineAlive } from 'audio-canary';

if (await isAudioPipelineAlive()) {
  const ctx = new AudioContext(); // safe
}
```

## Critical discovery: never `.close()` a dead context

Calling `AudioContext.close()` on a context whose output device has been removed can **crash `coreaudiod` system-wide** on macOS. Chrome sends a synchronous shutdown handshake to a daemon that's already in a degraded state. This cascades into a full OS audio crash requiring `killall coreaudiod`.

AudioCanary never closes dead contexts. It abandons them (GC handles cleanup) and attempts async revival instead.

## Why existing approaches don't work

| Approach | Problem |
|---|---|
| `enumerateDevices()` | Returns device metadata, not output health. Responds OK even when `AudioContext` would freeze. |
| `AudioContext.state` / `onstatechange` | Reports `"running"` with a stopped clock. `onstatechange` doesn't fire on device loss. |
| `ondevicechange` | Chrome only fires this for input (mic) changes, not output. |
| `OfflineAudioContext` | No hardware connection. Can't test hardware health. |
| `sinkId: { type: 'none' }` | Chrome/Edge only. No Safari, no Firefox. |
| Web Workers | `AudioContext` can't be constructed in a Worker. Main thread only. |
| `AudioWorklet` | Runs inside AudioContext. Needs a context first. |

## Browser compatibility

| Feature | Chrome | Safari | Firefox | Edge |
|---|---|---|---|---|
| Canary probe | Yes | Yes | Yes | Yes |
| Watchdog | Yes | Yes | Yes | Yes |
| Dead context revive | Yes | Yes | Yes | Yes |
| `setSinkId` rebind | 110+ | No | No | 110+ |

The core protection (canary + watchdog + revive) is fully cross-browser. `setSinkId` is progressive enhancement.

## Demo

Open [index.html](index.html) to see AudioCanary in action with a live status dashboard and real-time playback speed control.

## Origin

Discovered by [Robert Alexander](https://github.com/Sonified) while building [Sonara](https://github.com/Sonified/sonara) (Sounds of NASA: Research Activated), a web application that turns satellite data into sound using the Web Audio API.

The detailed technical writeup is in [AUDIO_CANARY_PATTERN.md](../sonara/AUDIO_CANARY_PATTERN.md).

March 2026.

## License

MIT
