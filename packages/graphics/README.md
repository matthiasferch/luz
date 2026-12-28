# Graphics services

`SceneRenderer` renders an already updated `Scene`. Construct it with a caller-owned
`RenderBackend`, a `ModelCompiler`, and an image decoder. The engine bundles its GLSL
sources, render pipelines, noise texture and reflectance lookup. It does not fetch
editor-hosted assets. Applications still supply scene, material and environment assets.

```ts
const resources = new ModelManager(backend, { resolveSurface })
await resources.prepareScene(scene)

const renderer = await SceneRenderer.create({
  backend,
  models: resources.compiler,
  decodeImage,
  signal: requests.signal
})
const diagnostics = new DebugRenderer(backend)
const debugSettings = createDebugSettings()
debugSettings.areModelBoundingBoxesVisible = true

// The host owns scheduling, canvas dimensions, camera aspect and simulation.
scene.update(deltaTime)
const frame = renderer.render(scene, { camera, target, time })
diagnostics.render(scene, camera, debugSettings, frame, pixelRatio)
```

The host image decoder receives a `Blob` and optional `AbortSignal` and returns a
`TexImageSource`. The optional [`@luz/browser` package](../browser/README.md) provides `decodeImage`
and `AnimationLoop`; applications can use them or supply their own adapters. Neither
the renderer nor the loaders start loops or select a browser decoder automatically.
`ImageLoader` accepts that decoder, a base URL and an optional binary reader.
`loadImage(path)` returns a host-decoded image for material textures; `loadSource(path)`
returns an `ImageSource` containing an image, decoded HDR pixels, or a KTX container.
Both methods cache CPU sources and evict failed requests for retry. `beginReload()`
and `clear()` cancel pending requests and reset those caches.

`EnvironmentLoader` borrows an `ImageLoader`. Its `load(definition)` method assembles
irradiance, radiance, optional sky, and rotation into `Environment`. Share the
image loader with material loading; the host owns its cache and cancellation lifecycle.
Pass the result to `renderer.setEnvironment(sources)`; GPU replacement is atomic on
allocation failure. `setEnvironment(null)` installs an empty environment.

Set `environment.projection` to `"viewport"` to display a 2D `sky` image fixed to
the viewport. The centered `fit` can be `"cover"` (default), `"contain"` (black
margins), or `"stretch"`. The nonnegative `intensity` scales the image in linear
space and defaults to 1. Lighting and reflections still use `irradiance` and
`radiance`. Omitting `projection` retains the directional environment sky.
`EntityLoader` resolves environment paths relative to their scene document.
Scene documents use `EnvironmentDefinition` from formats; `Scene.environment` keeps
those references with a required, normalized rotation. The graphics `Environment`
contains loaded sources and is never stored in the serialized scene.

Use `setRenderingSetting`, `setAntialiasingMode` and `setEnvironmentSetting` to update
rendering. Call `invalidateHistory()` after animation seeks, resets, or camera cuts.
Scene/camera replacement, visibility changes, resizing and settings changes invalidate
history automatically. Rendering restores the caller's unjittered camera projection,
including when a pass throws.

`FrameResult` contains dimensions, culling diagnostics, light batches, depth and its
jitter offset. GPU handles and light batches are borrowed until the next render, resize
or destruction. Consume them in the same frame. GPU diagnostics run after presentation
and have independent resources and settings. HTML annotations, text placement, legends,
timers, input and UI state belong to the application.

Model documents store each mesh's box as `boundingBox: BoundingBoxDefinition`.
`BoundingBoxCalculator` calculates a model's current world-space box, including its
skeletal pose. Projection helpers return a `ProjectedRectangle` with minimum and
maximum X/Y coordinates. Debug visibility uses `areModelBoundingBoxesVisible` and
`areBodyBoundingBoxesVisible`.

Destroy the debug renderer and scene renderer before their borrowed backend. Their
idempotent `destroy()` methods release their own allocations; model resources and the
destination target remain caller-owned. `ModelManager.releaseScene()` releases compiled
models, `beginReload()` refreshes source/compiler generations, and `destroy()` cancels
outstanding work and releases the facade's resources. Existing queues, pipelines,
compilers and `FrameRenderer` remain available for custom renderers.

Material compilation separates graph validation, CPU shader generation, topology
keys, and asynchronous texture binding. `GraphCompiler` coordinates these stages
and owns the resulting bindings; `MaterialCompiler` assembles and tracks render
materials. Constants and image paths remain outside topology keys so materials can
share pipeline programs. Failed or invalidated binding requests release acquired
textures before rejecting. Static material shader helpers are authored as `.glsl`.

Shaders remain `.glsl` files for editor tooling. Both Webpack builds use `asset/source`,
and Node/Vitest tests load the same assets. `npm run validate:shaders` compiles the shared
catalog. Pipeline assets use `.pipeline.json` and `pipeline.schema.json`; their document
type is `PipelineDefinition`. Pipeline documents contain shader selection and render
state only. Pass execution uses `RenderPass` and `executeRenderPass`; targets,
scissors and `clear: { color, depth, stencil }` belong to each invocation. `RenderQueue`
accepts these through its context, and `FrameRenderer` accepts per-stage `clear`
options. Move old `clearColor`, `clearDepth` and `clearStencil` pipeline fields into
these pass options; pipeline schemas reject them. Omitting `clear` preserves attachments.
The independent browser fixture is run after `npm run build:engine` with
`npm run test:gpu:smoke` from the repository
root; it imports only the engine bundle and rejects external built-in asset requests.

## Charcoal stylization

An opaque material can opt into a `CharcoalStyle` through `MaterialDefinition.stylization`. The regular graph supplies base color and emission. The shader uses rest positions for the pigment and reduces fine detail as the projected surface gets smaller. The main camera blends a dry edge and a directional smudge into the linear scene after the sky and fog are resolved, before antialiasing and optical effects. A depth tile cropped to the projected pose rejects hidden source fragments. Each stroke sample also tests the receiver depth without changing the scene depth. The smudge trails opposite the projected local +X axis and shortens as the mesh turns toward the camera. At small projected sizes, broader hatching, brighter flecks and a proportionally wider smudge preserve the charcoal texture. Optional `glowStrength` and `sparkleStrength` values range from 0 to 1 and default to 0. They use the same depth tile to add a soft rim and slowly pulsing silver flecks to the visible silhouette before bloom. The renderer shares one tile across visible stylized meshes, from 64 to 1024 pixels per side. Set `contourWidth` to zero to skip both passes. Shadow maps use the original geometry.

## Screen-space reflections

Enable the effect with `renderer.setRenderingSetting('screenReflections', 'isEnabled', true)`.
It defaults to off. The other settings are `quality` (default `medium`), `intensity`
(default 0.5), `blur` (default 0.55), `fadeDistance` (default 4 world units),
`maximumRoughness` (default 0.6) and `maximumDistance` (default 8 world units).
Blur ranges from 0 to 1. Zero skips both edge-aware blur passes and their intermediate
buffer. Reflections fade smoothly from contact to zero at the fade distance, measured
along the reflected ray. Maximum distance still limits ray tracing.
Low traces 16 steps at one third of each viewport dimension. Medium and High trace
32 and 64 steps respectively at half width and height.

The opaque ambient pass records the dominant specular lobe and material response.
After direct lighting, rays trace against visible opaque depth. Hits replace the
corresponding environment contribution before transmission and bloom. Misses and
screen edges retain environment lighting. Transparent objects and objects behind
visible geometry cannot appear in reflections. An active planar reflector takes
precedence on its own surface. Spatial filtering uses depth, normals and roughness.
Temporal antialiasing, when enabled, also stabilizes the result.
