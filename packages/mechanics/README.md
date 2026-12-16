# @luz/mechanics

Declarative interactions, boolean signals, and actuators for authored luz scenes.
`Scene.mechanics` is a `MechanicsRuntime`: it binds named components, validates
connections, advances at the fixed simulation timestep, and resets with the scene.
It has no DOM, renderer, or game-completion dependency.

`Mechanism` uses `schemaVersion: 4` with category `settings.type` and variant `settings.subtype` discriminators. Component
names are stable connection identifiers, independent of their behavior types.
Multiple sensors, conditions and material actuators can share one entity. Each material may have one actuator. Other category/subtype pairs are
limited to one per entity. Held objects, signal values, timers, and latches are
transient and do not serialize.

| Interface / type                               | Purpose                                                                                                                |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `SupportMechanic` / `support` + `surface`      | Horizontal rectangular support; world X/Z half-size and top height relative to the entity origin.                      |
| `InteractionMechanic` / `interaction` + `drag` | Surface-constrained dragging of a kinematic cuboid, starting on `surfacePath`.                                         |
| `SensorMechanic` / `sensor` + `presence`       | Owns a box volume and counts accepted bodies using center, foot-point, overlap, or containment tests. Emits `active`.  |
| `ConditionMechanic` / `condition` + `signal`   | ALL, ANY, or NOT of referenced signals, with activation/release delays and optional latch until reset. Emits `active`. |
| `TransformActuator` / `actuator` + `transform` | Moves between the initial position and an active offset at a bounded speed; carries supported draggable objects.       |
| `LightActuator` / `actuator` + `light`         | Controls intensity, color, range and spotlight cones from a signal.                                                    |
| `MaterialActuator` / `actuator` + `material`   | Overrides color, emission, roughness and metallic on a named material.                                                 |

`ActuatorMechanic` includes transform, light and material actuators.

For both appearance actuators, check only the properties that should change under **When active**. The original light or material determines all other values. When the signal switches off, the runtime restores the light and removes the material override.

**Actuator → Light** can set intensity when the signal is active. Enable **Color** for any light, **Range** for point and spot lights, and **Cone angle** or **Cone falloff** for spotlights. Unchecked properties use the values on the original light. Range is a positive distance in world units. The full cone angle is between 0° and 180° exclusively. Falloff is the difference between the outer and inner angles, from zero up to the full angle. Rotated or parented lights keep their transforms.

**Actuator → Material** targets a material on the same mesh. Choose the material in Blender and connect the source to a sensor or condition. The actuator multiplies the shader's final emission by `activeEmissionMultiplier` while the signal is on. The default multiplier is 1. An emission strength of zero stays dark. The inspector reports the live `emissionMultiplier`.

Check **Base color**, **Emission color**, **Roughness**, or **Metallic** to replace that input. Unchecked inputs use the original material graph, including textures. For example, setting only `activeBaseColor` makes the authored color return when the signal switches off. Colors are scene-linear RGB triples and each channel, roughness and metallic range from 0 to 1. Color overrides preserve alpha, emission strength and shader mixing weights. Glossy uses base color and roughness, while metallic applies to Principled. Each model keeps its own runtime-only `materialOverrides` map so instances sharing a compiled material can respond independently.

A signal connection identifies an exact entity, component, and output:

```ts
const source = {
  entityPath: 'LiftPlateSensor',
  component: 'sensor',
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

The optional scene `signals` dictionary exposes application-facing aliases for
signal references. Power the Exit exports `completion`, `liftPowered`, and
`gatePowered`. Its completion component is an ALL of the two plate sensors and
exit sensor, delayed 0.4 seconds and latched. The studio reads this signal to show
success and stop accepting drags. The runtime itself keeps accepting interactions.

Sensors evaluate before conditions; conditions evaluate in dependency order; actuators
then consume the results. Cycles and missing or non-signal references fail at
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
   **Add Mechanic**. Choose its **Type** and **Subtype**. Each entry has a unique component name. Names must not
   collide with the object's model/body/light component names.
2. Add **Support → Surface** to floor meshes and lift decks. Bounds derive from
   the mesh. Add **Interaction → Drag** to draggable boxes and choose a starting
   support. Use **Rigid Body → Active**, **Animated**, **Box** for these boxes.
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
4. Add **Condition → Signal** where needed. Choose ALL/ANY/NOT and add inputs. Every
   input selects an entity, a named sensor/condition component, and its Active output.
   Enable **Latch until reset** for persistent conditions.
5. Add **Actuator → Transform**, **Light** or **Material**, choose its source signal,
   and set motion, light or material properties. Lift decks can combine a
   support and transform actuator. Transform actuators require kinematic boxes.
6. Under **Scene Properties → luz Signals**, expose any named signals the
   application needs. Export the whole scene and play it in the studio.

Blender vectors use Blender X/Y/Z; the exporter converts them into engine axes
and bakes sensor-object scale into box dimensions and offsets. Runtime dimensions
are in world units. Connections use component names; update connections after
renaming components. Object references use Blender pickers and export as escaped
scene paths (`~0` for `~`, `~1` for `/`). Behaviors run in luz, not Blender playback.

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

Each `InteractionMechanic` can author `liftOffset` (world units, default `0.08`),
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

Static and kinematic obstacles block dragging. Dynamic bodies receive contact
impulses from the draggable: sweeps limit movement to a small bounded contact overlap, and the next
physics step uses the actual drag displacement to supply kinematic velocity.
Subsequent steps clear that velocity when the draggable stops.

In Blender, use **Mechanics → Interaction / Drag**. Movement axes are displayed as
Blender X/Y, which export to luz X/Z. Lift and snap distances use world units and
are independent of object scale. Support and collision tolerances remain internal.

## Current limits

Material and light actuators can run on rotated, animated or parented objects. Other mechanics require unparented, axis-aligned entities without active transform animations. Support surfaces are horizontal rectangles. Dragging currently has
only `mode: 'surface'`; it preserves height/rotation and checks support continuity
and swept collisions. Dynamic-body dragging is not implemented. Transform
actuators translate along authored trajectories without collision response;
authors must provide clearance. Rotating/scaling actuators and non-box sensors
are not implemented. Visual children remain supported; collection-instance and
standalone entity exports with mechanics are rejected.

Version 4 renames Logic to Condition; version 3 introduced categories and subtypes.
Version 3 Blender files retain their category through the stable enum ID; open
with the current extension and re-export. For version 2 sources, select the new
Type and Subtype first. Older JSON exports are rejected. Power the Exit includes
a regenerated source and export. Call `scene.captureSimulationState()` after
changing authored components or signals.

Run the Blender regression fixture with:

```sh
blender --background --factory-startup --python integrations/blender/tests/mechanics_fixture.py
```

## Signal history

`scene.mechanics.setSignalRecording(true)` starts a fresh, opt-in capture at the
current simulation tick. `inspectSignalHistory()` returns detached frames with
simulation time, tick, and every sensor/condition's output, desired condition,
and latch state. Recording happens after each mechanics update, so pulses between
render frames or inspector polls are retained. Unchanged ticks extend the capture
end time without adding frames. The latest 256 change frames are retained; older
frames are counted in `droppedFrames`.

`setSignalRecording(false)` freezes capture without changing the simulation.
`clearSignalHistory()` clears the buffer and captures a baseline when recording.
Reset and rebinding clear the buffer and restart its clock, preserving the recording
flag. A new runtime starts with recording off. History is transient and never
serialized. `inspect().outputs` exposes detached named signal references for graph
consumers without requiring knowledge of application-specific output names.
