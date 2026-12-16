# @luz/audio

`AudioRuntime` connects a scene's [audio actuators](../mechanics/README.md#sound-and-audio-actuators) to a backend. The browser adapter uses Web Audio. The engine has no scene-specific event names or imperative playback commands.

Create the runtime after loading and binding the scene. Supply the same binary reader as the model loader if the scene comes from a private snapshot. Otherwise the runtime fetches resolved clip URLs. A scene without sounds returns `undefined` and never creates an audio context.

```ts
const audio = AudioRuntime.create(scene, () => new WebAudioBackend())
audio?.setEnabled(true)
```

- Call `audio?.resume()` from a trusted pointer or keyboard gesture. Handle rejected promises and allow a later gesture to retry.
- Call `audio?.update(cameraEntity)` after updating world transforms each frame. Spatial cues follow the emitter and use linear attenuation down to silence at the authored range.
- Call `audio?.setEnabled(false)` on mute, simulation pause or page hide. Enabling restores currently active loops without replaying intervening one-shots.
- Call `audio?.dispose()` on scene replacement. This aborts reads, disconnects the mechanics callback and closes the backend.

The runtime shares one decode per clip URL per scene and limits playback to 24 voices. It evicts the oldest one-shot first, then the oldest loop. One-shots waiting for the first gesture or a slow decode expire after 300 ms. A failed sound load warns once per URL and leaves the simulation running.
