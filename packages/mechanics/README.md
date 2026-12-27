# @luz/mechanics

Declarative interactions, boolean signals, and actuators for authored luz scenes.
`Scene.mechanics` is a `MechanicsRuntime`: it binds named components, validates
connections, advances at the fixed simulation timestep, and resets with the scene.
It has no DOM, renderer, or game-completion dependency.

`Mechanism` uses `schemaVersion: 4` with category `settings.type` and variant `settings.subtype` discriminators. Component
names are stable connection identifiers, independent of their behavior types.
Multiple sensors, conditions, set actuators, audio actuators and material actuators can share one entity. Each material may have one actuator. Other category/subtype pairs are
limited to one per entity. Held objects, signal values, timers, and latches are
transient and do not serialize.

| Interface / type                                | Purpose                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `SupportMechanic` / `support` + `surface`       | Horizontal rectangular support; world X/Z half-size and top height relative to the entity origin.                           |
| `SupportMechanic` / `support` + `conveyor`      | Moves released kinematic drag objects along a path. Emits `active` while running, including when empty.                     |
| `InteractionMechanic` / `interaction` + `drag`  | Surface-constrained dragging of a dynamic or kinematic cuboid, starting on `surfacePath`.                                   |
| `InteractionMechanic` / `interaction` + `tap`   | Toggles the `active` output when the host reports a tap or click.                                                           |
| `PathMechanic` / `path` + `polyline`            | Stores one open polyline in world space.                                                                                    |
| `InteractionMechanic` / `interaction` + `walk`  | Follows a path with either camera projection. Emits `step` and `active`.                                                    |
| `CrossingMechanic` / `crossing` + `perspective` | Connects two path ends in an orthographic view. Emits `aligned` and `crossing`.                                             |
| `EmitterMechanic` / `emitter` + `ray`           | Traces a finite beam and positions an ordered pool of segment meshes.                                                       |
| `OpticMechanic` / `optic` + `mirror`            | Reflects incident beams at a two-sided circular aperture.                                                                   |
| `OpticMechanic` / `optic` + `splitter`          | Sends a hit into two authored local directions.                                                                             |
| `SensorMechanic` / `sensor` + `receiver`        | Emits `active` while any beam reaches the front of the aperture.                                                            |
| `SensorMechanic` / `sensor` + `presence`        | Owns a box volume and counts accepted bodies using center, foot-point, overlap, or containment tests. Emits `active`.       |
| `SensorMechanic` / `sensor` + `animation`       | Reports `started`, `playing`, `completed` and `looped` for one transform or skeletal clip.                                  |
| `SensorMechanic` / `sensor` + `impact`          | Pulses `active` for one step when a dynamic body hits a surface at or above `minimumSpeed` (m/s). `cooldown` is in seconds. |
| `ConditionMechanic` / `condition` + `signal`    | ALL, ANY, or NOT of referenced signals, with activation/release delays and optional latch until reset. Emits `active`.      |
| `SequenceCondition` / `condition` + `sequence`  | Publishes a named step and schedules one ordered transition per tick.                                                       |
| `MagnetActuator` / `actuator` + `magnet`        | Attaches a nearby kinematic load to a moving capture point and releases it in place.                                        |
| `TransformActuator` / `actuator` + `transform`  | Translates and turns a body, carrying supported kinematic objects.                                                          |
| `LightActuator` / `actuator` + `light`          | Controls intensity, color, range and spotlight cones from a signal.                                                         |
| `MaterialActuator` / `actuator` + `material`    | Overrides color, emission, roughness and metallic on a named material.                                                      |
| `AudioActuator` / `actuator` + `audio`          | Plays a named sound when a signal changes or loops it while the signal is active.                                           |
| `MessageActuator` / `actuator` + `message`      | Sends plain text and an optional title at scene start or when a signal becomes active.                                      |
| `SetActuator` / `actuator` + `set`              | Switches to a target scene set on a rising signal.                                                                          |

Assign `scene.onMessage = ({ title, text }) => showDialog(title, text)` to present messages in your application. The handler survives set changes. Set `source` to `'sceneStart'` to send a message on the first simulation step after loading a scene or calling `scene.restart()`. Stage resets, simulation resets and ordinary set changes do not repeat it. A signal reference fires once per rising edge. Messages have no output or transition. Dismissing a dialog leaves the signal alone. Use a latched condition for a one-time announcement until reset.

Transform, light and material actuators accept an **Activation duration** (`activationDuration`, seconds) and **Easing** (`easing`). Choose **Linear** (`linear`, default), **Ease In** (`easeIn`, quadratic), **Ease Out** (`easeOut`, quadratic), or **Ease In Out** (`easeInOut`, smoothstep). Release runs the same curve backward. A signal that changes mid-transition reverses from the current point. Pausing freezes progress and reset restores the authored values.

These three actuators switch immediately when duration is zero or omitted. To fade a plate rim, set **Activation duration** to 0.25 s, **Easing** to **Ease In Out**, and enable **Emission multiplier** under **When active**. Colors and surface factors blend from the shader's sampled values, including textures.

**Yaw offset** (`yawOffset`, signed degrees) turns a transform around its vertical axis through the object origin. Leave **Active offset** at zero for pure rotation or combine the two. Both use the same duration and easing. Enable **Incremental yaw** (`isYawIncremental`) to keep turning in the same direction on activation and deactivation. For example, a tap toggle with a 30° offset advances 30° per tap. The signal endpoints still track the toggle, while reset restores the initial orientation. A support turns its kinematic passengers with it. Dragging onto or along the rotating deck resumes when it stops. Keep the swept area clear of obstacles. Blender exports the horizontal center of a support mesh relative to its origin as an optional `offset` in local X/Z, with scale applied. To build a rotating arm, place the origin at the hub and model only the cargo floor on the support object. Put the beam and guards on child meshes. Only the floor carries cargo.

For constant motion, use **Linear** easing. To migrate an older transform, divide the length of its offset by its previous speed and enter the result in seconds. Remove `speed` from the mechanism settings before loading the scene.

For both appearance actuators, check only the properties that should change under **When active**. The original light or material determines all other values. When the signal switches off, the runtime restores the light and removes the material override.

**Actuator → Light** can set intensity when the signal is active. Enable **Color** for any light, **Range** for point and spot lights, and **Cone angle** or **Cone falloff** for spotlights. Unchecked properties use the values on the original light. Range is a positive distance in world units. The full cone angle is between 0° and 180° exclusively. Falloff is the difference between the outer and inner angles, from zero up to the full angle. Rotated or parented lights keep their transforms.

**Actuator → Material** targets a material on the same mesh. Choose the material in Blender and connect the source to a sensor or condition. The actuator multiplies the shader's final emission by `activeEmissionMultiplier` while the signal is on. The default multiplier is 1. An emission strength of zero stays dark. The inspector reports the live `emissionMultiplier`.

Check **Base color**, **Emission color**, **Roughness**, or **Metallic** to replace that input. Unchecked inputs use the original material graph, including textures. For example, setting only `activeBaseColor` makes the authored color return when the signal switches off. Colors are scene-linear RGB triples and each channel, roughness and metallic range from 0 to 1. Color overrides preserve alpha, emission strength and shader mixing weights. Glossy uses base color and roughness, while metallic applies to Principled. Each model keeps its own runtime-only `materialOverrides` map so instances sharing a compiled material can respond independently.

A signal connection identifies an exact entity, mechanic, and output:

```ts
const source = {
  entityPath: 'LiftPlateSensor',
  mechanic: 'sensor',
  output: 'active'
} as const

scene.mechanics.readSignal(source)
scene.mechanics.getSignal('completion') // Named alias from scene.signals, or undefined.

if (scene.mechanics.beginDrag('EnergyCell')) {
  scene.mechanics.slide('EnergyCell', targetWorldX, targetWorldZ)
  scene.mechanics.endDrag()
}
scene.resetSimulation()
```

The optional `signals` dictionary exposes aliases for signal references. Shared and active set signals are available through `scene.mechanics.getSignal(name)`. A name such as `completion` has no special meaning to the runtime.

## Walking and perspective crossings

Give a Blender curve a **Path · Polyline** mechanic. Each path contains one open POLY spline with two or more points. The exporter bakes `points` in world space once. Use an **Interaction · Walk** on an upright root facing positive X without a physics body. Set `path` to the starting path entity. A single path works in both orthographic and perspective views. Pass taps in normalized device coordinates to `mechanics.walkTo(camera, x, y)`. The tap radius is measured in world units. The walker's `step` output pulses once per step length and `active` means it reached the final point.

For a skinned walker, set `walkAction` and optionally `idleAction`, `ascendAction` and `descendAction` to clips on one animated model on the walker. Author each moving clip as one in-place cycle with two footfalls. Distance traveled drives the cycle and the step signal. Idle runs on the animation clock. Missing slope clips fall back to the walk cycle.

A skinned walker eases into motion, turns toward the path, and slows down near a stop. By default, `speed` applies to every segment. Set `slopeSpeed` to override the speed on ascents and descents. Both values measure distance along the path per second. In Blender, set **Slope Speed** to zero to inherit **Speed**.

For stairs, set `isStepAligned` and place a path point at each tread center. The walker fits a whole number of steps to each segment and stops at the nearest point on an incline. Level segments still accept intermediate destinations.

For an optical illusion, place **Crossing · Perspective** on a separate object. Connect the last point of `fromPath` to the first point of `toPath`. Walkers follow outgoing connections from their starting path and can retrace that route. Use an ordered chain with one connection per endpoint, without branches or cycles. Set `approachClearance` along the end of `fromPath` and `departureClearance` along the start of `toPath`. The distances stay attached to those paths when walking back. On a shared path, the previous departure and next approach must add up to less than the path length. The crossing exposes `aligned` while the endpoints coincide in the orthographic view and `crossing` during traversal. The first camera view after loading or resetting establishes the starting state without triggering one-shot sounds or emission sweeps driven by `aligned`. Looped sounds and persistent material changes still follow the signal. Subsequent alignments trigger the cues.

Call `mechanics.updateCrossingView(camera)` after updating the view and before stepping the scene. In orthographic orbit mode, ease by the signed correction returned by `mechanics.getCrossingSnap(yaw, pitch)` in radians after pointer release. Author a matching camera elevation and a snap angle in degrees. Hold the view while `mechanics.isCrossing` is true. The walker stays at the nearer landing's depth in the clearance zone. Perspective cameras can walk up to the gap but cannot open the crossing.

For a foreground support that blocks the join, set **Reveal surface** and **Occluder** on the crossing. Cover the approach in plan view with a static, planar convex quad. Select a dedicated static mesh on the nearer side. The exporter stores the four guide corners in perimeter order as `revealSurface` and the entity path as `occluderPath`. The runtime projects the guide and the model bounds onto the horizontal axis of the orthographic view. While their silhouettes overlap, the selected model draws behind the approach. The depth offset eases out once the footprints separate. The view can pass the solved angle in either direction without opening the route early. The offset affects the entire selected model and depth-based effects in that camera. World transforms, lighting coordinates and shadow draws stay unchanged. If a path runs on the occluding mesh, parent the path to the mesh with **Keep Transform**. The walker and destination marker inherit that path's depth adjustment. During a crossing the walker uses the nearer landing, then follows the new path. Supply mesh bounding boxes for full coverage. A mesh without bounds uses the destination endpoint as a fallback.

## Scene sets

Use `sets` and `initialSet` together. Each key selects a definition with a display `name`, `entities`, and optional `camera` (entity path), `colliders` and `signals`. Scene-level content stays shared. Use `EntityLoader` for external asset references. It loads local entities on demand. Re-entering a set creates fresh local objects.

```ts
const advance = {
  type: 'actuator',
  subtype: 'set',
  source,
  target: 'relay',
  transition: 'fade',
  activationDuration: 1.2,
  easing: 'easeInOut'
} as const
```

The first rising edge in a tick wins. Instant transitions are the default. A fade splits the total duration (default 0.8 seconds) between covering and revealing the view. Keep calling `scene.update(dt)` during a transition. The host can draw a black overlay with opacity `scene.setFade` and block input while `scene.isChangingSet`. Audio follows the fade automatically with the browser backend.

For manual navigation, await `scene.activateSet(key)`, `scene.resetSet()` or `scene.restart()`. The last one also resets shared simulation state. Use `scene.subscribeToSets(listener)` to refresh camera and object references after a switch. The returned function removes the listener. Use `onPrepareSet(content, candidate)` for GPU uploads and camera checks, `onReleaseSet(content)` for releasing outgoing resources and `onSetError` for actuator failures. Failed preparation keeps the current set playable. Manual calls reject on failure.

## Signal outputs

An **Animation** sensor observes one clip on its own entity. Set `animation` to a transform clip name or add `model` to select a skeletal clip on a named model component. The sensor works on nested objects. Binding fails if the clip is missing.

- `started` pulses on the first positive advance after autoplay, play or restart. Resuming partway through a clip and scrubbing do not fire it.
- `playing` stays high while the clip is playing, including across loop boundaries. It goes low on pause, stop or one-shot completion.
- `completed` pulses when a one-shot reaches its end through playback.
- `looped` pulses when a looping clip wraps. A wrap does not also emit `started`.

Use these outputs in conditions, scene signals and actuators. Connect `started` to an Audio actuator with `onActivate` for an ignition cue, or `playing` to `whileActive` for a continuous motor. The sound component only stores the clip and playback properties. Direct audio connections respond in the frame that advances the clip, including during `scene.update(deltaTime, false)`. Other mechanics run on fixed simulation ticks.

A single-source actuator can use `entityPath: '.'` to reference a mechanic on its own entity. Blender uses this form for local animation and audio connections in reusable entities so each instance can have its own root name. Use an explicit entity path for scene signals.

A drag interaction emits `active` from pickup until release, including while the object is stationary. Transform, light and material actuators expose three mutually exclusive outputs. `inactive` means the original endpoint, `transition` means between endpoints in either direction, and `active` means the fully activated endpoint. An instantaneous switch skips `transition`. Audio and set actuators have no outputs.

Sensors evaluate first. Conditions and actuators then evaluate in dependency order. Immediate cycles and missing or non-signal references fail at
binding. Movement into a sensor is detected on the following simulation step.
NOT requires exactly one input; ALL and ANY require at least one. Delays require
the desired state to remain continuous, and a latch clears only on reset.

A presence sensor has an entity-relative, world-unit box offset and half-size.
`acceptedPaths` explicitly selects bodies. `minimumCount` sets the activation
threshold. `isReleaseRequired` excludes the currently dragged object;
`isSupportRequired` additionally requires an Interaction / Drag mechanic and complete surface
support. With these flags off, ordinary dynamic rigid bodies can activate sensors.
Center and foot-point tests inspect the body center or bottom-center; overlap
uses collider intersection, while containment requires the whole body bounds to
fit inside the box. A sensor needs no physical collider of its own.

## Blender authoring

1. Select an object, open **Object Properties → luz Mechanics**, and choose
   **Add Mechanic**. Choose its **Type** and **Subtype**. Each entry has a unique mechanic name. Names must not
   collide with the object's model/body/light component names.
2. Add **Support → Surface** to floor meshes and lift decks. Bounds derive from
   the mesh. Add **Interaction → Drag** to draggable boxes and choose a starting
   support. Use **Rigid Body → Active** with **Box** collision. Enable **Animated**
   for kinematic boxes that stay in place. Leave it off for dynamic boxes that
   respond to collisions between drags.
3. Add **Sensor → Presence** to a mesh or Empty. Set box half-size and offset,
   accepted-object collection, detection test, count, delays, and release/support
   requirements. With viewport **Overlays** and **Gizmos** enabled in Object Mode,
   cyan boxes show the actual sensor bounds, including offset and object scale.
   Select the object and drag its box handles to resize. For multiple sensors on
   one object, use that entry's **Edit Box** button to choose the editable box.
   A face/edge/corner drag updates **Box half-size** and **Box offset**, keeping
   the opposite side anchored. Top/front/side views preserve the depth axis;
   orbit or switch views to edit that dimension. Undo restores the edit.
   **Show detection box** controls the viewport display only; it does not disable
   detection or change exports. The object's ordinary Empty display is separate.
   These gizmos add no mesh objects or exported geometry.
   For collisions, add **Sensor → Impact** to a dynamic rigid body. The solver
   measures closing speed along the contact normal, including rotation. The
   sensor emits a one-step pulse on the next fixed update. All contacts on
   that body in a step share the strongest hit. Use **Minimum Speed** to
   ignore gentle contacts and **Cooldown** to suppress rapid rebounds.
4. Add **Condition → Signal** where needed. Choose ALL/ANY/NOT and add inputs. Every
   input selects **Entity → Mechanic → Output**. The picker lists conveyors, drag and tap interactions,
   sensors, conditions and transform, light and material actuators. Ordinary support surfaces, audio actuators
   and set actuators have no signal outputs.
   Enable **Latch until reset** for persistent conditions.
5. Add **Actuator → Transform**, **Light** or **Material**, choose its source signal,
   and set motion, light or material properties. Lift decks can combine a
   support and transform actuator. Physical transform actuators require kinematic boxes or cylinders. Bodyless parts can move locally under a parent.
6. Under **Scene Properties → luz Signals**, expose any named signals the
   application needs. Export the whole scene and play it in the studio.

Blender vectors use Blender X/Y/Z; the exporter converts them into engine axes
and bakes sensor-object scale into box dimensions and offsets. Runtime dimensions
are in world units. Connections use mechanic names. Update connections after
renaming mechanics. Object references use Blender pickers and export as escaped
scene paths (`~0` for `~`, `~1` for `/`). Behaviors run in luz, not Blender playback.

## Optical paths and tap controls

1. Add **Emitter → Ray** to an unparented object with applied rotation. Set its optical center, direction and total range in world units. Supply a **Beam segments** collection with one unparented mesh per span. Each mesh should be centered at its origin, one unit long on Blender Z (luz Y), with an emissive material and shadow casting disabled. Give each emitter its own meshes without physics, animations or mechanics. A ray emits **Active** while its set is running, even when an obstacle interrupts the beam. Connect it to a **While active** audio actuator for a continuous emitter sound.
2. Add **Optic → Mirror** and set the local normal and radius. The reflection uses the incident direction and the rotated normal. **Optic → Splitter** captures beams passing within its radius and emits along two local directions from the intersection. Enable **Three-way splitter** to use three outward directions as interchangeable channels. A beam must enter within the **Acceptance angle** (6° by default) of a channel. The other two channels emit the outgoing rays. The splitter's **Active** signal follows accepted hits, so a material actuator can illuminate the core. Rotating either object rotates its optical settings. Apply scale before authoring offsets and radii.
3. Add **Sensor → Receiver** and point its normal toward incoming light. Connect its **Active** output to conditions or actuators. The closest aperture or physics obstruction wins. Optical owners use their apertures instead of their picking bodies. Other bodies and scene colliders block beams. A visual mesh alone does not block them.
4. For a switch, add **Interaction → Tap** to an active box or cylinder body. Connect its output to a transform actuator on a kinematic body to rotate it. An object can combine drag and a pure yaw actuator with zero translation. Dragging preserves the angle, and turning preserves the position.

Beam meshes are sorted by name at export and traced breadth first. Each branch inherits the remaining range. Each span consumes one mesh, so a splitter followed by two mirrors needs five meshes. Empty spans are hidden and tracing stops when the pool runs out, even if two mirrors face each other.

Input hosts can pick from `tappablePaths` and `draggablePaths`. Call `tap(path)` on release for a completed tap. On a dual-purpose target, wait for movement beyond the tap threshold before calling `beginDrag`. Cancelled gestures should never call `tap`. Reset clears all toggles.

## Named transforms and sequences

A transform can use a single `source` and `offset` or a nonempty `targets` array. Each target defines `name`, `source`, `offset` and optional `yawOffset` in degrees. Targets are relative to the authored local pose. No selected target returns to rest. Conflicting signals keep the current destination. A new request interpolates from the current pose. A pure rotation takes `activationDuration` seconds per 90°. Other named motions use that duration for each move. The original single-source form retains its timing and incremental yaw.

A named transform emits `target:<name>` at its requested endpoint and `atTarget` whenever settled. `inactive` means resting, `active` means at a named endpoint and `transition` means in motion.

A `sequence` condition has an `initialStep` and named `steps`. Each step has ordered `transitions` with a `source` reference and a destination step named by `target`. The current `step:<name>` output stays fixed for the tick. The first true transition schedules the next step after ordinary signals and actuator movement. All sequences publish together on the next nonzero tick. This permits feedback through a sequence while direct signal cycles remain invalid. `active` identifies noninitial, nonterminal steps. `completed` identifies a step without outgoing transitions. Reset clears pending steps and restores the initial output.

## Magnetic attachment

The `magnet` actuator takes a `source`, `acceptedPaths` and a positive `captureDistance`. When powered it captures the nearest eligible kinematic box within that distance of its origin. It follows parent motion while preserving the load's orientation and world-space offset. Switching off releases the load in place. `active` means holding and `inactive` means empty. Loads must be independent scene roots without another motion controller. The author supplies the path, clearance and any drop interlocks.

## Conveyor supports

Choose **Support → Conveyor** on a stationary mesh. The mesh bounds define its intake.
Assign a single open **Poly** curve as the delivery path. Start at the loading surface and
end on a support with enough room for the whole box. The exporter stores the path as local
foot positions in `route`. The runtime follows the segments at `speed` world units per second,
keeping the box upright and preventing dragging during transport. Lay out the route clear of
obstacles and other cargo. The path prescribes motion and does not simulate belt friction.

For a loop, assign a second open Poly curve as the return path. Snap its start to an
intermediate delivery vertex and its end to the first delivery vertex. At that junction,
the active signal selects delivery. Otherwise the object travels back and tries again.
The signal is sampled once per pass. Reset clears transit and restores the authored pose.

## Runtime inspection

`scene.mechanics.inspect()` returns a detached `MechanicsInspection` snapshot
with a simulation tick and one entry per entity path and named component. Reading
or modifying a snapshot never advances or changes the runtime. Geometry and
actuator positions describe the current pose; sensor candidates and signal
conditions describe the last mechanics evaluation. A sensor has no evaluation
until the first tick after binding/reset. Held status and the latest drag rejection
can change between ticks. Reset clears diagnostics, timers, and the tick counter.

Sensor diagnostics are captured by the same tests that determine the occupant
count. They include inside/outside, held state, optional support checks, and the
final counted decision. Signal snapshots retain the actual condition and debounce
state, including a latched output whose current condition is false. All inspection
data is transient and excluded from serialized definitions.

Hosts can call `scene.stepSimulation()` to advance exactly one fixed physics,
animation, and mechanics tick. This discards any fractional accumulated time and
clears pose interpolation so the resulting pose is immediately visible. The host
owns pause state and should use `scene.update(0, false)` between manual steps to
freeze animation as well as physics.

## Drag controls

Each drag interaction can author `liftOffset` (world units, default `0.08`),
`liftDuration` and `settleDuration` (seconds, defaults `0.18` and `0.14`),
`touchRadius` (CSS pixels, default `28`), `movementAxes` (`xz`, `x`, or `z`, default
`xz`), and `snapStep` (world units, default `0`). These optional settings preserve
existing scenes when omitted. Zero disables lift, touch assistance, or snapping.
Zero duration makes that transition instant. Blender exposes these as **Lift Duration**
and **Settle Duration** beneath **Grab lift offset**.
`getInteraction(path)` returns a detached copy of the authored drag settings.

The studio uses lift only during rendering and touch radius only for near-miss
pickup on touchscreens; direct ray hits still work. The runtime constrains movement
and snaps targets before testing support and swept collisions. The grid is anchored
to the object's initial position, remains stable across grabs, and applies only to
enabled axes. Platform transport still carries supported objects normally.

A dynamic box can start on its support or one layer up on another draggable
dynamic box. For a stack, set both boxes' starting surface to the deck beneath
them. Dragging the top box keeps its pickup height over the deck until release,
when it drops under gravity. During a drag,
`body.effectiveMotionType` becomes `kinematic` while the serialized `motionType`
stays `dynamic`. Release or cancellation restores simulation at the current
pose with no throw velocity. Reset restores the starting pose.

Static and kinematic obstacles block dragging when the collision groups and masks of both objects permit contact. Dynamic bodies receive contact
impulses from the draggable: sweeps limit movement to a small bounded contact overlap, and the next
physics step uses the actual drag displacement to supply kinematic velocity.
Subsequent steps clear that velocity when the draggable stops.

In Blender, use **Mechanics → Interaction / Drag**. Movement axes are displayed as
Blender X/Y, which export to luz X/Z. Lift and snap distances use world units and
are independent of object scale. Support and collision tolerances remain internal.

## Current limits

Material, light and audio actuators can run on rotated, animated or parented objects. Magnets may follow a parent, and bodyless transform actuators can drive unanimated children.
Other mechanics require unparented entities without active transform animations.
Drag bodies may rotate about the vertical axis. Other physical mechanics start
axis-aligned. Support surfaces are horizontal rectangles. Surface dragging preserves
orientation and checks support continuity and swept collisions. Free XZ drags
slide along obstacles on oblique contact. Axis-constrained and snapped drags
stay on their authored paths. If a moving obstacle overlaps a held box, pulling
away from the contact lets the box escape. Dynamic boxes
return to physics on release. Transform actuators translate and turn along authored
trajectories without collision response, so authors must provide clearance.
Pitch, roll and scaling actuators are unsupported. Presence sensors require a box. Visual
children remain supported. Collection-instance and standalone entity exports
with mechanics are rejected.

Version 4 renames Logic to Condition; version 3 introduced categories and subtypes.
Version 3 Blender files retain their category through the stable enum ID; open
with the current extension and re-export. For version 2 sources, select the new
Type and Subtype first. Older JSON exports are rejected. Cell Circuit includes
a regenerated source and export. Call `scene.captureSimulationState()` after
changing authored components or signals.

Run the Blender regression fixture with:

```sh
blender --background --factory-startup --python integrations/blender/tests/mechanics_fixture.py
```

## Sound and audio actuators

In Blender, open **Object Properties → luz Sounds** and add a named sound. Select or open a WAV or MP3 file. Use **Play** to audition it. The exporter reads external or packed clips and writes one file per content hash under `sounds/`. Each sound holds a volume, playback pitch, spatial toggle and range in world units. Turn off **Spatial** for global cues.

On the same object, add **luz Mechanics → Actuator → Audio**. Choose the sound and connect its source to any available signal output. Several actuators can use the same sound. Playback modes are:

- **On Activate** (`onActivate`) plays once on a rising edge.
- **On Deactivate** (`onDeactivate`) plays once on a falling edge.
- **While Active** (`whileActive`) loops until the input turns off. For a motor use the motion actuator's `transition` output. Reversing before reaching an endpoint keeps the loop running.

Activation duration and easing shape the fade-in and, for loops, fade-out. A one-shot plays to its natural end. Reset and drag cancellation do not trigger release cues. The first user gesture enables browser playback. See [the audio runtime](../audio/README.md) for integration details.

## Signal history

`scene.mechanics.setSignalRecording(true)` starts a fresh, opt-in capture at the
current simulation tick. `inspectSignalHistory()` returns detached frames with
simulation time, tick, and one sample per entity, mechanic and output.
Sensor and condition samples include the desired condition and latch state. Recording happens after each mechanics update, so pulses between
render frames or inspector polls are retained. Unchanged ticks extend the capture
end time without adding frames. The latest 256 change frames are retained; older
frames are counted in `droppedFrames`.

`setSignalRecording(false)` freezes capture without changing the simulation.
`clearSignalHistory()` clears the buffer and captures a baseline when recording.
Reset and rebinding clear the buffer and restart its clock, preserving the recording
flag. A new runtime starts with recording off. History is transient and never
serialized. `inspect().outputs` exposes detached named signal references for graph
consumers without requiring knowledge of application-specific output names.
