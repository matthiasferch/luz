# luz Blender extension

Export Blender scenes and reusable entities for luz. Requires **Blender 5.0 or later**.

## Installation

These steps work on Windows, macOS, and Linux without a terminal. If you already
have the extension ZIP, skip to step 2.

1. Download the [luz Blender extension](https://studio.luzjs.dev/luz-exporter.zip). To build the same ZIP from this checkout, run `npm run build:extension`. The ZIP is written to `dist/luz-exporter.zip`.
2. In Blender, open **Edit > Preferences > Get Extensions**, open the menu, and choose **Install from Disk**.
3. Select the ZIP file and enable **luz Scene and Entity Exporter**.

Disable any older installation of the exporter before enabling the new one.

## Hosted studio

Choose **Scene Properties → luz Export → Open in luz**. Choose an export destination the first time, then save the Blender file to remember its destination and publishing identity. In the hosted studio, choose **Connect Blender** and leave the connection window open. **Export Again** updates the private preview. Reopen the studio from Blender to start a new connection after a browser refresh.

Open **Scene → Load scene** to browse the demo scenes and your published scenes. Choose **Sign in to see your scenes** if prompted. Return to the preview, set the camera, rendering and playback, then choose **Scene → Publish scene** and confirm the upload. Re-exporting stays private until you publish again. Choose **Manage publications** in the scene picker to copy a link or unpublish a scene.

## Basic usage

- **Export a scene:** Choose **File > Export > luz Scene (.scene.json)**.
- **Export an entity:** Select the root object, then choose **File > Export > luz Entity (.entity.json)**.

Choose a local directory for the exported scene and keep its generated assets together. Use **Open in luz** to preview it in the hosted studio.

Spot, sun, and point lights are supported; area lights are not yet supported.

Mesh shading preserves Blender's face-corner normals, including smooth and flat
faces, sharp edges, and custom normals. For rounded boxes, use **Shade Smooth**
and the Bevel modifier's **Harden Normals** option; add a **Weighted Normal**
modifier after Bevel when needed. Enable **Apply Modifiers** when exporting to
include the modifier result. Triangulation preserves these normals and UV seams.

Set an object's Boolean custom property `luz_preview_only` to true to exclude its
components from exports, even when **Only visible objects** is disabled. This is
useful for Blender-only preview volumes. If exported children need the object's
transform, it remains as an empty parent.

## Saved export settings

After the first successful scene export, the destination and options appear under
**Scene Properties > luz Export**. Use **Export Again**, or press **F3** and search
for **luz Export Again**, to repeat it without opening a file dialog. Right-click
the command to assign a shortcut. Save the `.blend` file to retain these settings;
destinations are stored relative to the Blender file where possible.

**Scene Properties → luz Interaction → Pick up and push rigid bodies** controls
direct interaction with dynamic bodies in Studio. Disable it to prevent taps,
grabs, throws and keyboard pushes. Physical collisions and authored drag
mechanics still work. The scene JSON stores this as `isRigidBodyInteractionEnabled`.
Scenes without the property default to enabled.

**Object Properties > luz Export** controls exclusion, continuous collision detection,
the startup animation, default looping and the active action's playback override.
**Light Data Properties > luz Lighting** controls the light power multiplier and
shadow softness. Existing `luz_*` custom properties populate these controls directly.
Gravity, mass, friction, restitution and animated rigid bodies come from Blender's
native scene and rigid-body settings. Rigid bodies must share a Blender collision
collection to block one another during simulation or a drag. For example, put
a rail stop in collection 2 and its carriage in collections 1 and 2 so other
objects in collection 1 can cross the stop.

## Environments and assets

Use an HDR/EXR Environment Texture connected to the World Background, optionally
through a Mapping node with Z rotation. Packed environment images are supported.
**World Properties > luz Environment** independently controls the camera background
and diffuse environment lighting. Choose **Black** to keep reflections with a black
backdrop. **From World nodes** also understands the demos' Mix Color/Light Path
setups for camera-black and glossy-only environments; unsupported graphs report an error.
The lighting image, strength and rotation remain authored in the World nodes.

For a fixed 2D background choose **Camera background → Image**, select or open an
image and adjust **Intensity**. **Cover** crops around the center to fill the viewport,
**Contain** shows the entire image with black margins and **Stretch** fills the view
without preserving proportions. The exporter collects the image, including packed files.
An image alone contributes no lighting. Add a World environment for reflections and
diffuse lighting. **Align atmosphere to viewport** locks the optional atmospheric
layers independently of the image.

Referenced material images, including packed files and images inside material groups,
are collected into the exported asset directory with content-based filenames.
Supported non-color data images are converted to PNG when needed. Missing textures
fail the export rather than silently changing the material. Source image paths and
Blender lighting are not modified. Adjacent texture/environment license notices are copied.

Exports prepare models, animation, textures and environments before publishing the
scene JSON once. Preparation failures preserve the previous export; publication
failures roll back replaced dependencies. Compiled environments are cached by content
and settings, so new lighting does not overwrite maps used by an earlier export.

## Atmosphere and material sweeps

In **World Properties → luz Atmosphere**, enable any combination of **Aurora**, **Stardust**
and **Height Fog**. These layers are shared by all sets. The first two move in sky
coordinates. Speed zero freezes a layer. Height fog begins at the specified world Z
and increases over the vertical depth below it. Background distance locates the sky
for fog blending. These effects render in luz and leave the lighting maps untouched.

Enable **Align background to viewport** to frame the sky and its height fog using
the active scene camera at export. The view adapts to the viewport aspect ratio
while you orbit. The aurora and stardust still animate. Fog on objects uses their
world height, and reflections follow the live camera. Leave this off for a sky
that rotates with the world.

On a mesh, add **Object Properties → luz Mechanics → Actuator → Material**. Select a
material, connect a signal, set a positive activation duration and enable **Emission sweep**.
The highlight travels from U 0 to U 1 on the active UV map. Center V and width use
unwrapped UV units. Use the same V and U range on adjacent meshes to continue a sweep
across them. The effect ends at full activation and stays off during release.

## Charcoal materials

Select an opaque material and choose **Material Properties → luz Stylization → Style → Charcoal**. Preview the result in luz after export. **None** leaves the material graph unchanged and omits the optional `stylization` field. Grain and hatching follow the original surface through skeletal animation. The hatching angle is exported in degrees. The contour is a separate depth-tested effect. **Contour Irregularity** breaks up the edge. **Smudge Strength** controls the reach and density of rubbed charcoal. For a trailing effect, point the mesh’s local +X axis forward. Use **Glow Strength** for a soft blue-violet rim and **Sparkle Strength** for silver flecks that brighten and fade over time. Both default to zero and work independently of bloom. Set **Contour Width** to zero to render only the surface shading.

## Animation

Enable **Export animation** in the export dialog, then choose an **Animation Source**:

- **Timeline:** Export the animation over the scene's frame range.
- **Action clips:** Export separate clips from assigned actions and actions in NLA tracks.

To trigger sound from an animation, add **Object Properties → luz Mechanics → Sensor → Animation** to the animated object. Choose **Object** for a transform clip or **Model** for a skeletal clip on the mesh. Enter the exported clip name. Enable **Export animation** so the exporter can check the target.

Add a clip under **luz Sounds** and an **Actuator → Audio** on the same object. Select the sound and connect the Animation sensor. Choose **Started** with **On Activate** for individual shots or **Playing** with **While Active** for a looping motor. **Completed** fires at the end of a one-shot and **Looped** fires when a clip wraps. These local connections also export with a reusable entity.

For **Interaction · Walk**, add the mechanic to the skinned mesh and select **Walk action**. You can also assign **Idle action**, **Ascend action** and **Descend action**. The choices come from the mesh's armature. Keep each clip assigned or in an NLA track and export with **Action clips**. Each moving action should cover two steps in place. For stairs, enable **Align to steps** and place one path point at the center of each tread.

Enable **Animate in place** to remove horizontal travel, for example for a walking
or running character. Leave **Export animation** disabled to export a static
snapshot at the current frame.

In the editor, open **View > Animations**, select the animation target, and choose
an animation to play.

An object with exactly one exported transform animation plays it automatically on
load. This applies to both Timeline and Action clips, including nested objects and
entity exports. Objects with multiple clips wait for a selection unless **Startup
animation** names an exported clip. Use **Loop animations by default** on the object
or the active action's **Loop/Once** override to control repetition. Without an
override, playback remains once; autoplay does not imply looping.

### Camera navigation

Select a camera and open **Camera Data Properties → luz Navigation**.
Each camera object has its own settings, even if several objects share a lens.
**Free** is the default. Choose **Orbit** to rotate around a fixed **Pivot** in
Blender world coordinates. Negative pitch looks downward. Horizontal rotation
remains unrestricted. Equal pitch limits lock the elevation.

- Perspective cameras use **Minimum Distance** and **Maximum Distance** along
  the viewing axis, measured in scene units.
- Orthographic cameras use **Minimum Orthographic Scale** and **Maximum
  Orthographic Scale**. Set both to the lens’s **Orthographic Scale** to lock
  zoom. Zooming keeps the camera at its original depth. The exporter converts
  the lens and both limits to vertical spans using Blender’s sensor fit and
  render aspect ratio. Studio fits this frame to the display after zooming.

**Pan Limit** sets how far the pivot can move from the center toward a screen
edge. Set it to 0% to center the pivot. **Vertical Cap** also limits vertical
movement as a percentage of the camera distance for perspective views or
the visible height for orthographic views. Studio honors
these limits without sets or mechanics. Camera animation and live tracking
take precedence over manual orbit controls.

### Track a moving object with a camera

On the camera, add an object **Track To** constraint. Pick the rigid body as the
target, set **Track Axis** to **−Z**, **Up** to **Y**, and **Influence** to **1**.
Use world space for both objects and leave **Target Z** off. Export the camera
and target together. The camera aims at the target's origin as it moves in luz,
including during a grab or throw. This also works with **Export animation** off.
For an offset aim point, target an Empty parented to the body.

Live tracking uses the last enabled constraint on the camera. Bone targets,
other axis or space settings, and animated constraint controls retain Blender's
evaluated pose or Timeline animation. For reusable entities and collection
instances, include the target inside the same exported hierarchy.

The extension is licensed under [GPL-3.0-or-later](luz_exporter/LICENSE).

### Scene sets

1. Put the objects for each set into its own Blender collection. Keep each parent and its children together. Objects outside these collections remain shared.
2. Open **Scene Properties → luz Sets**. Click **Add Set** for each collection. Give it a stable key, display name, collection and optional camera. Select **Initial Set**.
3. Use **Isolate Set** to edit and render one set with its shared scenery. This temporarily disables rendering on the other editable set collections, which also affects scenes that share them. **Show All** restores visibility and preserves collections already disabled for rendering. A scene export includes all registered sets even when one is isolated.
4. On a trigger object, add **Object Properties → luz Mechanics → Actuator → Set**. Connect an entity, mechanic and output. Choose **Target Set** and **Instant** or **Fade**. For a fade, specify the total duration and easing.

For a dialog, add **Object Properties → luz Mechanics → Actuator → Message**, enter **Text** and optionally a **Title**. For an introduction, choose **Trigger → Scene Start** on an object in the initial set or a shared collection. This fires once on the first simulation step after loading or restarting the game. Resetting a stage keeps the dialog closed. For a completion dialog, choose **Trigger → Signal** and connect the completion condition’s **Active** output. Studio shows the plain text once when the signal turns on. Latch the condition to keep it from firing again until reset. The message itself does not change sets.

A set can use shared objects and its own objects. Shared mechanics can reference other shared objects. Named signals inherit the scope of their source. Sets can reuse signal names as long as they do not conflict with shared names. Keep transitions explicit. Leaving out a set actuator keeps the current set open for interaction.

### Transform targets and sequences

On a **Transform** actuator, use the single source for a two-pose movement or **Add Target** for named poses. Each target has an independent signal, translation and yaw relative to the starting pose. The target list replaces the single source. No active inputs return to rest. Multiple active inputs keep the last target. Pure rotations use **Activation duration** per 90°. Use each target's named output to detect arrival, or **At Target** for any settled pose including rest. Moving parts without rigid bodies may be parented. A physical actuator needs an unparented animated box or cylinder.

For coordinated movements, add **Condition → Sequence**. Name the steps, choose **Initial step** and add transitions under each step. Choose the source entity, mechanic and output, then select **Go to**. Use the arrows to order guards by priority. A step with no transitions is terminal. Connect the named step outputs to actuators and use their end signals as transition guards. The first true guard schedules one change for the next simulation tick. Update connections and destinations if you rename a step or target.

### Magnetic pickup

Add **Actuator → Magnet** to an Empty at the capture point. Parent it to the moving part, set **Capture distance** and select a collection of independent **Active → Animated** box bodies. The nearest accepted origin within that distance attaches while powered. Cutting power releases it in place. Use **Active** to detect a held load and **Inactive** to detect an empty magnet. Place presence sensors at destinations to prevent occupied drops in your sequence.

### Perspective crossing visibility

Use **Object Properties → luz Mechanics → Crossing → Perspective**. Measure **Approach clearance** back from the end of **From path** and **Departure clearance** forward from the start of **To path** along the curves. The distances stay on those sides in both directions. A closed crossing stops the walker at the near limit. Tapping inside an aligned crossing sends the walker to the opposite limit. On a path shared by two crossings, leave space between the two limits.

Leave **Reveal surface** and **Occluder** empty for ordinary crossings. To keep an approach visible through the overlap, place a single flat, convex quad over its full footprint in top view. Select the nearer support as the occluder. The whole selected mesh draws behind the approach in the crossing camera during the overlap, so use a separate static mesh for anything that must stay in front. Use **Wire** display for the guide. Disable its render visibility and export with **Only visible objects**, or set its custom property `luz_preview_only` to true. The exporter reads the guide's base vertices in world space. Apply any modifiers on the guide first. Check the overlap by dragging the camera through the join and back before releasing it.
