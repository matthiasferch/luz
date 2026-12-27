"""Exercise named behaviors, signal wiring, coordinate conversion and saved properties."""

import importlib.util
import math
import tempfile
import wave
from pathlib import Path

import bpy
from mathutils import Matrix, Quaternion, Vector

source = Path(__file__).resolve().parents[1] / 'luz_exporter/exporter.py'
specification = importlib.util.spec_from_file_location('mechanics_exporter', source)
exporter = importlib.util.module_from_spec(specification)
specification.loader.exec_module(exporter)
exporter.register()
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)


def create_object(name, behavior_type, subtype, mechanic):
    bpy.ops.mesh.primitive_cube_add()
    obj = bpy.context.object
    obj.name = name
    settings = obj.luz_mechanisms.add()
    settings.type = behavior_type
    settings.subtype = subtype
    settings.name = mechanic
    return obj, settings


def connect(reference, obj, mechanic):
    reference.source = obj
    reference.mechanic = mechanic


surface, support = create_object('Deck', 'support', 'surface', 'support')
cell, drag = create_object('Cell/A~B', 'interaction', 'drag', 'drag')
bpy.ops.rigidbody.object_add()
cell.rigid_body.kinematic = True
drag.surface = surface
assert abs(drag.lift_offset - 0.08) < 1e-6
assert drag.touch_radius == 28 and drag.movement_axes == 'xz' and drag.snap_step == 0
assert abs(drag.lift_duration - 0.18) < 1e-6
assert abs(drag.settle_duration - 0.14) < 1e-6
drag.lift_duration = 0.25
drag.settle_duration = 0.5
drag.lift_offset = 0.25
drag.touch_radius = 48
drag.movement_axes = 'z'
drag.snap_step = 0.5
detector, sensor = create_object('Detector', 'sensor', 'presence', 'sensor')
sensor.sensor_extents = (0.4, 0.5, 0.1)
sensor.sensor_offset = (1, 2, 3)
sensor.is_support_required = True
accepted = bpy.data.collections.new('Weights')
accepted.objects.link(cell)
sensor.accepted = accepted
condition = detector.luz_mechanisms.add()
condition.name = 'condition'
condition.type = 'condition'
condition.subtype = 'signal'
condition['type'] = 400
assert condition.type == 'condition'
condition.is_latched = True
connect(condition.inputs.add(), detector, 'sensor')
lift, motion = create_object('Lift', 'actuator', 'transform', 'motion')
connect(motion.source, detector, 'condition')
motion.offset = (1, 2, 3)
motion.yaw_offset = -1.5707963267948966
reference = bpy.context.scene.luz_signals.add()
reference.name = 'completion'
connect(reference, detector, 'condition')
bpy.ops.object.light_add(type='POINT')
lamp = bpy.context.object
lamp.name = 'Indicator'
illumination = lamp.luz_mechanisms.add()
illumination.name = 'illumination'
illumination.type = 'actuator'
assert illumination.subtype == 'transform'
illumination.subtype = 'light'
illumination.type = 'sensor'
assert illumination.subtype == 'presence'
illumination.type = 'actuator'
assert illumination.subtype == 'transform'
illumination.subtype = 'light'
connect(illumination.source, detector, 'sensor')
paths = {obj: (obj.name,) for obj in (surface, cell, detector, lift, lamp)}
node = dict(
    rotation=[0, 0, 0, 1], components={'body': dict(type='body', motionType='kinematic', volume=dict(type='cuboid'))}
)
assert 'offset' not in exporter.build_mechanisms(surface, paths, node)['support']['settings']
surface.data.transform(Matrix.Translation((0.25, -0.75, 0)))
surface.scale = (2, 3, 1)
bpy.context.view_layer.update()
deck = exporter.build_mechanisms(surface, paths, node)['support']['settings']
assert deck['offset'] == [0.5, 2.25] and deck['halfSize'] == [2, 3]
assert exporter.build_mechanisms(cell, paths, node)['drag']['settings'] == dict(
    type='interaction',
    subtype='drag',
    mode='surface',
    surfacePath='Deck',
    liftOffset=0.25,
    liftDuration=0.25,
    settleDuration=0.5,
    touchRadius=48,
    movementAxes='z',
    snapStep=0.5,
)
settings = exporter.build_mechanisms(detector, paths, node)
assert settings['sensor']['schemaVersion'] == 4
assert settings['sensor']['settings']['acceptedPaths'] == ['Cell~1A~0B']
assert settings['condition']['settings']['inputs'] == [dict(entityPath='Detector', mechanic='sensor', output='active')]
movement = exporter.build_mechanisms(lift, paths, node)['motion']['settings']
assert movement['offset'] == [1, 3, -2]
assert movement['yawOffset'] == -90
assert 'isYawIncremental' not in movement
motion.is_yaw_incremental = True
assert exporter.build_mechanisms(lift, paths, node)['motion']['settings']['isYawIncremental']
motion.is_yaw_incremental = False
assert not hasattr(motion, 'speed') and not hasattr(motion, 'motion_timing')
assert 'speed' not in movement and 'activationDuration' not in movement and 'easing' not in movement
motion.activation_duration = 2
motion.easing = 'easeInOut'
timed = exporter.build_mechanisms(lift, paths, node)['motion']['settings']
assert timed['activationDuration'] == 2 and timed['easing'] == 'easeInOut' and 'speed' not in timed
assert settings['sensor']['settings']['offset'] == [1, 3, -2]
assert all(
    abs(a - b) < 1e-6 for a, b in zip(settings['sensor']['settings']['shape']['extents'], [0.4, 0.1, 0.5], strict=True)
)
assert exporter.build_scene_signals(bpy.context.scene, paths)['completion']['mechanic'] == 'condition'


light_settings = exporter.build_mechanisms(lamp, paths, dict(rotation=[0, 0, 0, 1], components={}))['illumination'][
    'settings'
]
assert light_settings['type'] == 'actuator' and light_settings['subtype'] == 'light'
assert 'speed' not in light_settings and 'offset' not in light_settings
assert 'activationDuration' not in light_settings and 'easing' not in light_settings
illumination.activation_duration = 0.5
illumination.easing = 'easeIn'
fade = exporter.build_mechanisms(lamp, paths, node)['illumination']['settings']
assert fade['activationDuration'] == 0.5 and fade['easing'] == 'easeIn'
assert 'activeIntensity' not in light_settings and 'inactiveIntensity' not in light_settings
assert not hasattr(illumination, 'inactive_intensity') and not illumination.override_active_intensity
illumination.override_active_intensity = True
illumination.active_intensity = 0
assert 'activeColor' not in light_settings and 'activeRange' not in light_settings
illumination.override_active_color = True
illumination.active_color = (0.5, 0, 1)
illumination.override_active_range = True
illumination.active_range = 8
illumination.override_active_cone_angle = True
illumination.active_cone_angle = math.radians(60)
illumination.override_active_cone_falloff = True
illumination.active_cone_falloff = 0
lamp.parent = lift
aimed = dict(rotation=[0.5, 0.5, 0.5, 0.5], components={})
point = exporter.build_mechanisms(lamp, paths, aimed)['illumination']['settings']
assert point['activeIntensity'] == 0 and 'inactiveIntensity' not in point
assert point['activeColor'] == [0.5, 0, 1] and point['activeRange'] == 8
assert 'activeConeAngle' not in point and 'activeConeFalloff' not in point
lamp.data.type = 'SUN'
sun = exporter.build_mechanisms(lamp, paths, aimed)['illumination']['settings']
assert 'activeRange' not in sun and sun['activeColor'] == [0.5, 0, 1]
lamp.data.type = 'SPOT'
spot = exporter.build_mechanisms(lamp, paths, aimed)['illumination']['settings']
assert abs(spot['activeConeAngle'] - 60) < 0.0001 and spot['activeConeFalloff'] == 0
assert 'inactiveConeAngle' not in spot and spot['activeRange'] == 8

original_sensor = exporter.get_sensor_matrix_values(sensor)
edited_matrix = Matrix.Diagonal((0.6, 0.7, 0.2, 1))
edited_matrix.translation = (0.25, -0.5, 0.1)
edited_values = tuple(value for column in edited_matrix.col for value in column)
exporter.set_sensor_matrix_values(sensor, edited_values)
assert all(abs(a - b) < 1e-6 for a, b in zip(sensor.sensor_extents, (0.6, 0.7, 0.2), strict=True))
assert all(abs(a - b) < 1e-6 for a, b in zip(sensor.sensor_offset, (0.25, -0.5, 0.1), strict=True))

detector.location = (3, -2, 1)
detector.scale = (2, -3, 0.5)
bpy.context.view_layer.update()
exported = exporter.build_mechanisms(detector, paths, node)['sensor']['settings']
world_matrix = detector.matrix_world @ exporter.get_sensor_matrix(sensor)
corners = [world_matrix @ Vector((x, y, z)) for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]
engine_corners = [exporter.transform_vector(exporter.transformation_matrix, point) for point in corners]
engine_origin = exporter.transform_vector(exporter.transformation_matrix, detector.location)
for axis in range(3):
    center = engine_origin[axis] + exported['offset'][axis]
    extent = exported['shape']['extents'][axis]
    assert abs(min(point[axis] for point in engine_corners) - (center - extent)) < 1e-5
    assert abs(max(point[axis] for point in engine_corners) - (center + extent)) < 1e-5

# A top-view drag must preserve depth despite coincident front/back cage handles.
assert exporter.get_sensor_locked_axes(detector, Quaternion((1, 0, 0, 0))) == (2,)
exporter.set_sensor_matrix_values(sensor, original_sensor, locked_axes=(2,))
assert abs(sensor.sensor_extents.z - 0.2) < 1e-6
assert abs(sensor.sensor_offset.z - 0.1) < 1e-6
exporter.set_sensor_matrix_values(sensor, [float('nan')] * 16)
assert abs(sensor.sensor_extents.z - 0.2) < 1e-6
collapsed = tuple(value for column in Matrix.Diagonal((0, 1, 1, 1)).col for value in column)
exporter.set_sensor_matrix_values(sensor, collapsed)
assert abs(sensor.sensor_extents.x - 0.001) < 1e-6
exporter.set_sensor_matrix_values(sensor, original_sensor)
detector.location = (0, 0, 0)
detector.scale = (1, 1, 1)

second_sensor = detector.luz_mechanisms.add()
second_sensor.name = 'secondSensor'
second_sensor.type = 'sensor'
second_sensor.subtype = 'presence'
assert exporter.get_editable_sensor_index(detector) == 0
detector.luz_sensor_index = 2
assert exporter.get_editable_sensor_index(detector) == 2
second_sensor.is_sensor_visible = False
assert exporter.get_editable_sensor_index(detector) == 0
detector.luz_mechanisms.remove(2)
assert 'is_sensor_visible' not in exporter.build_mechanisms(detector, paths, node)['sensor']['settings']


def assert_invalid(call, message):
    try:
        call()
    except RuntimeError as error:
        assert message in str(error), str(error)
    else:
        raise AssertionError('Expected authoring validation to fail')


source, ray = create_object('Emitter', 'emitter', 'ray', 'beam')
assert exporter.signal_outputs(ray) == exporter.ACTIVE_OUTPUT
ray.segments = bpy.data.collections.new('Beam Spans')
assert_invalid(lambda: exporter.build_mechanisms(source, paths, node), 'beam meshes')
bpy.ops.mesh.primitive_cube_add()
span = bpy.context.object
ray.segments.objects.link(span)
ray.optical_offset = (1, 2, 3)
ray_paths = {span: ('Span',)}
beam = exporter.build_mechanisms(source, ray_paths, node)['beam']['settings']
assert beam['direction'] == [0, 0, -1] and beam['offset'] == [1, 3, -2] and beam['segmentPaths'] == ['Span']
receiver, aperture = create_object('Receiver', 'sensor', 'receiver', 'lit')
assert exporter.build_mechanisms(receiver, paths, node)['lit']['settings']['normal'] == [0, 0, 1]
aperture.optical_normal = (0, 0, 0)
assert_invalid(lambda: exporter.build_mechanisms(receiver, paths, node), 'Zero optical direction')
aperture.optical_normal = (0, -1, 0)
mirror, optic = create_object('Mirror', 'optic', 'mirror', 'optic')
turn = mirror.luz_mechanisms.add()
turn.type, turn.subtype, turn.name = 'interaction', 'tap', 'turn'
assert exporter.build_mechanisms(mirror, paths, node)['turn']['settings'] == dict(type='interaction', subtype='tap')
assert exporter.signal_outputs(turn) and not exporter.signal_outputs(optic)
optic.subtype = 'splitter'
assert exporter.signal_outputs(optic) == exporter.ACTIVE_OUTPUT
assert 'thirdDirection' not in exporter.build_mechanisms(mirror, paths, node)['optic']['settings']
optic.is_three_way = True
ports = exporter.build_mechanisms(mirror, paths, node)['optic']['settings']
assert ports['thirdDirection'] == [0, 0, 1] and ports['acceptanceAngle'] == 6
assert exporter.build_mechanisms(mirror, paths, node)['optic']['settings']['secondDirection'] == [1, 0, 0]

node['components']['body']['volume']['type'] = 'cylinder'
assert exporter.build_mechanisms(mirror, paths, node)['turn']['settings']['subtype'] == 'tap'
assert exporter.build_mechanisms(lift, paths, node)['motion']['settings']['subtype'] == 'transform'
assert_invalid(lambda: exporter.build_mechanisms(cell, paths, node), 'Box collision')
node['components']['body']['volume']['type'] = 'cuboid'

assert_invalid(lambda: exporter.build_mechanisms(cell, paths, dict(node, components={})), 'Active rigid body')
node['components']['body']['motionType'] = 'static'
assert_invalid(lambda: exporter.build_mechanisms(cell, paths, node), 'Active rigid body')
node['components']['body']['motionType'] = 'dynamic'
assert exporter.build_mechanisms(cell, paths, node)['drag']['settings']['surfacePath'] == 'Deck'
assert exporter.build_mechanisms(lift, paths, dict(node, components={}))['motion']['settings'] == timed
assert_invalid(lambda: exporter.build_mechanisms(lift, paths, node), 'Animated enabled')
yaw = dict(node, rotation=[0, math.sin(0.1), 0, math.cos(0.1)])
assert exporter.build_mechanisms(cell, paths, yaw)['drag']['settings']['surfacePath'] == 'Deck'
assert_invalid(lambda: exporter.build_mechanisms(surface, paths, yaw), 'applied rotation')
tilted = dict(node, rotation=[math.sin(0.1), 0, 0, math.cos(0.1)])
assert_invalid(lambda: exporter.build_mechanisms(cell, paths, tilted), 'vertical-axis rotation')
node['components']['body']['motionType'] = 'kinematic'
assert_invalid(lambda: exporter.build_mechanisms(detector, {surface: ('Deck',)}, node), 'exported object')
motion.source.mechanic = 'missing'
assert_invalid(lambda: exporter.build_mechanisms(lift, paths, node), 'mechanic with outputs')
assert exporter.search_mechanics(motion.source, None, '') == ['sensor', 'condition']
assert motion.source.bl_rna.properties['mechanic'].name == 'Mechanic'
motion.source.source = surface
assert not motion.source.mechanic and not exporter.search_mechanics(motion.source, None, '')
motion.source.source = cell
assert exporter.search_mechanics(motion.source, None, '') == ['drag']
motion.source.source = detector
motion.source.mechanic = 'condition'
condition.name = 'sensor'
assert_invalid(lambda: exporter.build_mechanisms(detector, paths, node), 'unique')
condition.name = 'condition'
strip, glow = create_object('Lift Strip', 'actuator', 'material', 'glow')
strip.parent = lift
connect(glow.source, detector, 'sensor')
assert_invalid(lambda: exporter.build_mechanisms(strip, paths, node), 'choose a material')
border = bpy.data.materials.new('Border')
strip.data.materials.append(border)
glow.material = border
assert not hasattr(glow, 'inactive_emission_multiplier') and not glow.override_active_emission_multiplier
glow.override_active_emission_multiplier = True
glow.active_emission_multiplier = 6
active_only = exporter.build_mechanisms(strip, paths, node)['glow']['settings']
assert active_only['activeEmissionMultiplier'] == 6 and 'inactiveEmissionMultiplier' not in active_only
border.name = 'Cyan Border'
assert exporter.build_mechanisms(strip, paths, node)['glow']['settings'] == dict(
    type='actuator',
    subtype='material',
    material='Cyan Border',
    activeEmissionMultiplier=6,
    source=dict(entityPath='Detector', mechanic='sensor', output='active'),
)

glow.enable_emission_sweep = True
assert_invalid(lambda: exporter.build_mechanisms(strip, paths, node), 'positive duration')
glow.sweep_center = 0
glow.sweep_width = 0.03125
glow.sweep_intensity = 4
glow.sweep_color = (0.5, 0.75, 1)
glow.activation_duration = 0.25
glow.easing = 'easeOut'
glow.override_active_base_color = True
glow.active_base_color = (0.25, 0.5, 0)
glow.override_active_emission_color = True
glow.active_emission_color = (0, 0, 0)
glow.override_active_roughness = True
glow.active_roughness = 0
glow.override_active_metallic = True
glow.active_metallic = 1
authored_glow = exporter.build_mechanisms(strip, paths, node)['glow']['settings']
assert authored_glow['emissionSweep'] == dict(center=0, width=0.03125, intensity=4, color=[0.5, 0.75, 1])
world = bpy.context.scene.world
assert not exporter.export_atmosphere(None)
assert not exporter.export_atmosphere(world)
world.luz.enable_aurora = True
world.luz.aurora_elevation = math.radians(-18)
aurora_only = exporter.export_atmosphere(world)
assert list(aurora_only) == ['aurora'] and aurora_only['aurora']['elevation'] == -18
world.luz.align_to_viewport = True
assert_invalid(lambda: exporter.export_atmosphere(world), 'active scene camera')
bpy.ops.object.camera_add(location=(1, 2, 3), rotation=(math.pi / 2, 0, 0))
bpy.context.scene.camera = bpy.context.object
bpy.context.view_layer.update()
world.luz.enable_height_fog = True
world.luz.enable_stardust = True
world.luz.fog_height = -3
world.luz.stardust_speed = 0.25
atmosphere = exporter.export_atmosphere(world, bpy.context.scene.camera)
assert atmosphere['viewportAnchor']['translation'] == [1, 3, -2]
assert all(abs(a - b) < 1e-6 for a, b in zip(atmosphere['viewportAnchor']['rotation'], [0, 0, 0, 1], strict=True))
assert atmosphere['heightFog']['height'] == -3 and atmosphere['stardust']['speed'] == 0.25
assert authored_glow['activationDuration'] == 0.25 and authored_glow['easing'] == 'easeOut'
assert authored_glow['activeBaseColor'] == [0.25, 0.5, 0]
assert authored_glow['activeEmissionColor'] == [0, 0, 0]
assert authored_glow['activeRoughness'] == 0 and authored_glow['activeMetallic'] == 1
assert not any(key.startswith('inactive') for key in authored_glow)

assert not hasattr(bpy.types.Scene, 'luz_guidance')
assert not hasattr(bpy.types.Scene, 'luz_completion_signal')
assert not bpy.context.scene.luz_sets
assert 'completion' in exporter.build_scene_signals(bpy.context.scene, paths)
message = lift.luz_mechanisms.add()
message.name = 'notice'
message.type = 'actuator'
message.subtype = 'message'
connect(message.source, lift, 'motion')
message.activation_duration = 1
assert message.message_trigger == 'signal'
assert not exporter.signal_outputs(message)
assert_invalid(lambda: exporter.build_mechanisms(lift, paths, node), 'needs text')
message.message_text = 'Exit reached'
message.message_trigger = 'sceneStart'
assert exporter.build_mechanisms(lift, paths, node)['notice']['settings']['source'] == 'sceneStart'
message.message_trigger = 'signal'
assert 'title' not in exporter.build_mechanisms(lift, paths, node)['notice']['settings']
message.message_title = 'Complete'
assert exporter.build_mechanisms(lift, paths, node)['notice']['settings'] == dict(
    type='actuator',
    subtype='message',
    source=dict(entityPath='Lift', mechanic='motion', output='active'),
    title='Complete',
    text='Exit reached',
)


def create_walk_path(name, location):
    curve = bpy.data.curves.new(name, 'CURVE')
    curve.dimensions = '3D'
    spline = curve.splines.new('POLY')
    spline.points.add(1)
    spline.points[0].co = (0, 0, 0, 1)
    spline.points[1].co = (1, 0, 1, 1)
    obj = bpy.data.objects.new(name, curve)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    mechanic = obj.luz_mechanisms.add()
    mechanic.name = 'polyline'
    mechanic.type = 'path'
    assert mechanic.subtype == 'polyline'
    assert not exporter.signal_outputs(mechanic)
    return obj


lower = create_walk_path('Lower/Path', (1, 2, 3))
upper = create_walk_path('Upper', (4, 5, 6))
traveler, walk = create_object('Traveler', 'interaction', 'walk', 'walk')
bridge, crossing = create_object('Bridge', 'crossing', 'perspective', 'perspective')
bpy.context.view_layer.update()
paths.update({obj: (obj.name,) for obj in (lower, upper, traveler, bridge)})
walk.walk_path = lower
crossing.from_path = lower
crossing.to_path = upper
crossing.approach_clearance = 0.25
crossing.departure_clearance = 0.65
crossing.snap_angle = math.radians(12)
assert exporter.build_mechanisms(lower, paths, node)['polyline']['settings']['points'] == [[1, 3, -2], [2, 4, -2]]
lower.data.splines[0].use_cyclic_u = True
assert_invalid(lambda: exporter.build_mechanisms(lower, paths, node), 'open poly spline')
lower.data.splines[0].use_cyclic_u = False
walk_settings = exporter.build_mechanisms(traveler, paths, node)['walk']['settings']
assert walk_settings['path'] == 'Lower~1Path' and 'snapAngle' not in walk_settings and 'routes' not in walk_settings
assert 'walkAction' not in walk_settings and 'slopeSpeed' not in walk_settings
walk.slope_speed = 1.25
rig = bpy.data.objects.new('Walker Rig', bpy.data.armatures.new('Walker Bones'))
bpy.context.collection.objects.link(rig)
traveler.modifiers.new('Skin', 'ARMATURE').object = rig
animation = rig.animation_data_create()
animation.action = bpy.data.actions.new('Stride')
walk.walk_action = animation.action
walk.is_step_aligned = True
walk.idle_action = bpy.data.actions.new('Unrelated')
assert not exporter.is_walk_action(walk, walk.idle_action)
assert_invalid(lambda: exporter.build_mechanisms(traveler, paths, node), 'from its own armature')
walk.idle_action = None
animated = exporter.build_mechanisms(traveler, paths, node)['walk']['settings']
assert animated == dict(walk_settings, walkAction='Stride', isStepAligned=True, slopeSpeed=1.25)
assert exporter.build_mechanisms(bridge, paths, node)['perspective']['settings'] == dict(
    type='crossing',
    subtype='perspective',
    fromPath='Lower~1Path',
    toPath='Upper',
    snapAngle=12,
    approachClearance=0.25,
    departureClearance=0.65,
)
bpy.ops.mesh.primitive_plane_add(size=2, location=(1, 2, 3))
guide = bpy.context.object
guide.name = 'Landing Guide'
guide['luz_preview_only'] = True
crossing.reveal_surface = guide
assert_invalid(lambda: exporter.build_mechanisms(bridge, paths, node), 'both a reveal surface')
crossing.occluder = cell
bpy.context.view_layer.update()
projection = exporter.build_mechanisms(bridge, paths, node)['perspective']['settings']
assert projection['occluderPath'] == 'Cell~1A~0B'
assert projection['revealSurface'] == [[0, 3, -1], [2, 3, -1], [2, 3, -3], [0, 3, -3]]
guide.data.vertices[0].co.z += 0.5
assert_invalid(lambda: exporter.build_mechanisms(bridge, paths, node), 'planar convex quad')
guide.data.vertices[0].co.z -= 0.5
assert [item[0] for item in exporter.signal_outputs(walk)] == ['active', 'step']
alignment = bpy.context.scene.luz_signals.add()
alignment.name = 'alignment'
connect(alignment, bridge, 'perspective')
assert alignment.output == 'aligned'
alignment.output = 'crossing'
assert exporter.build_signal_reference(alignment, paths)['output'] == 'crossing'
with tempfile.TemporaryDirectory() as directory:
    clip = Path(directory) / 'motor.wav'
    with wave.open(str(clip), 'wb') as output:
        output.setparams((1, 2, 22050, 0, 'NONE', 'NONE'))
        output.writeframes(bytes(1024))
    sound = lift.luz_sounds.add()
    sound.name = 'motor'
    sound.clip = bpy.data.sounds.load(str(clip))
    sound.pitch = 0.75
    sound.volume = 0.25
    target = Path(directory) / 'sounds'
    document = Path(directory) / 'scenes/lift.scene.json'
    components = {}
    exporter.export_sounds(lift, components, target, str(document))
    assert components['motor']['clip'].startswith('../sounds/')
    assert components['motor']['pitch'] == 0.75
    assert next(target.iterdir()).read_bytes() == clip.read_bytes()
    sound.clip.pack()
    clip.unlink()
    assert exporter.load_sound_preview(sound.clip).length > 0
    components = {}
    exporter.export_sounds(lift, components, target, str(document))
    assert len(list(target.iterdir())) == 1
    actuator = lift.luz_mechanisms.add()
    actuator.name = 'spin'
    actuator.type = 'actuator'
    actuator.subtype = 'audio'
    actuator.playback = 'whileActive'
    actuator.sound = 'motor'
    connect(actuator.source, lift, 'motion')
    assert exporter.search_mechanics(actuator.source, None, '') == ['motion']
    actuator.source.output = 'transition'
    assert_invalid(lambda: exporter.build_mechanisms(lift, paths, node), 'needs a sound')
    emitted = exporter.build_mechanisms(lift, paths, dict(node, components={**node['components'], **components}))[
        'spin'
    ]['settings']
    assert emitted['source'] == dict(entityPath='Lift', mechanic='motion', output='transition')
    assert emitted['sound'] == 'motor' and emitted['playback'] == 'whileActive'
    actuator.source.mechanic = 'spin'
    assert_invalid(lambda: exporter.build_signal_reference(actuator.source, paths), 'mechanic with outputs')
    actuator.source.mechanic = 'motion'
    actuator.source.output = 'transition'
    playback = lift.luz_mechanisms.add()
    playback.name = 'playback'
    playback.type = 'sensor'
    playback.subtype = 'animation'
    host = dict(node, components={**node['components'], **components})
    assert_invalid(lambda: exporter.build_mechanisms(lift, paths, host), 'needs an animation name')
    playback.animation_name = 'Rise'
    actuator.source.mechanic = 'playback'
    for output in ('started', 'playing', 'completed', 'looped'):
        actuator.source.output = output
        settings = exporter.build_mechanisms(lift, paths, host)
        assert settings['spin']['settings']['source'] == dict(entityPath='Lift', mechanic='playback', output=output)
        assert settings['playback']['settings'] == dict(type='sensor', subtype='animation', animation='Rise')
    playback.animation_target = 'model'
    assert exporter.build_mechanisms(lift, paths, host)['playback']['settings']['model'] == lift.data.name
    filename = str(Path(directory) / 'mechanics.blend')
    bpy.ops.wm.save_as_mainfile(filepath=filename)
    bpy.ops.wm.open_mainfile(filepath=filename)
    assert bpy.data.objects['Cell/A~B'].luz_mechanisms['drag'].surface == bpy.data.objects['Deck']
    assert bpy.data.objects['Traveler'].luz_mechanisms['walk'].walk_path.name == 'Lower/Path'
    link = bpy.data.objects['Bridge'].luz_mechanisms['perspective']
    assert link.from_path.name == 'Lower/Path' and link.to_path.name == 'Upper'
    assert link.reveal_surface.name == 'Landing Guide' and link.occluder.name == 'Cell/A~B'
    assert bpy.context.scene.luz_signals['alignment'].output == 'crossing'
    assert not bpy.context.scene.luz_sets
    restored_drag = bpy.data.objects['Cell/A~B'].luz_mechanisms['drag']
    assert restored_drag.lift_offset == 0.25 and restored_drag.touch_radius == 48
    assert restored_drag.lift_duration == 0.25 and restored_drag.settle_duration == 0.5
    assert restored_drag.movement_axes == 'z' and restored_drag.snap_step == 0.5
    assert bpy.data.objects['Detector'].luz_mechanisms['sensor'].accepted.name == 'Weights'
    assert bpy.data.objects['Detector'].luz_mechanisms['condition'].inputs[0].mechanic == 'sensor'
    assert bpy.context.scene.luz_signals['completion'].mechanic == 'condition'
    assert bpy.data.objects['Detector'].luz_mechanisms['condition'].type == 'condition'
    restored = bpy.data.objects['Detector'].luz_mechanisms['sensor']
    assert exporter.get_sensor_matrix_values(restored) == original_sensor
    assert (restored.type, restored.subtype) == ('sensor', 'presence')
    restored_glow = bpy.data.objects['Lift Strip'].luz_mechanisms['glow']
    assert restored_glow.material == bpy.data.materials['Cyan Border']
    assert restored_glow.enable_emission_sweep and restored_glow.sweep_center == 0
    assert exporter.export_atmosphere(bpy.context.scene.world, bpy.context.scene.camera) == atmosphere
    assert restored_glow.active_emission_multiplier == 6
    assert restored_glow.activation_duration == 0.25 and restored_glow.easing == 'easeOut'
    restored_motion = bpy.data.objects['Lift'].luz_mechanisms['motion']
    restored_lift = bpy.data.objects['Lift']
    assert restored_lift.luz_mechanisms['notice'].message_text == 'Exit reached'
    assert restored_lift.luz_mechanisms['notice'].message_title == 'Complete'
    assert restored_lift.luz_sounds['motor'].clip.packed_file
    assert restored_lift.luz_mechanisms['spin'].source.output == 'looped'
    assert restored_lift.luz_mechanisms['playback'].animation_name == 'Rise'
    assert restored_lift.luz_mechanisms['playback'].animation_target == 'model'
    assert restored_motion.activation_duration == 2
    assert restored_motion.easing == 'easeInOut'
    assert restored_glow.override_active_base_color and list(restored_glow.active_base_color) == [0.25, 0.5, 0]
    assert restored_glow.override_active_emission_color and list(restored_glow.active_emission_color) == [0, 0, 0]
    assert restored_glow.override_active_roughness and restored_glow.active_roughness == 0
    assert restored_glow.override_active_metallic and restored_glow.active_metallic == 1
    restored_light = bpy.data.objects['Indicator'].luz_mechanisms['illumination']
    assert (restored_light.type, restored_light.subtype) == ('actuator', 'light')
    assert restored_light.activation_duration == 0.5 and restored_light.easing == 'easeIn'
    assert restored_light.override_active_intensity
    assert restored_light.override_active_color and list(restored_light.active_color) == [0.5, 0, 1]
    assert restored_light.override_active_range and restored_light.active_range == 8
    assert (
        restored_light.override_active_cone_angle and abs(math.degrees(restored_light.active_cone_angle) - 60) < 0.0001
    )
    assert restored_light.override_active_cone_falloff and restored_light.active_cone_falloff == 0
scene = bpy.context.scene
for name in ('Lift Set', 'Dock Set', 'Hidden Set'):
    entry = scene.luz_sets.add()
    entry.name = name
    entry.collection = bpy.data.collections.new(name)
    scene.collection.children.link(entry.collection)
lift, dock, hidden = scene.luz_sets
hidden.collection.hide_render = True
bpy.ops.scene.luz_edit_set(action='isolate', index=1)
assert lift.collection.hide_render and not dock.collection.hide_render
bpy.ops.scene.luz_edit_set(action='isolate', index=0)
assert not lift.collection.hide_render and dock.collection.hide_render
bpy.ops.scene.luz_edit_set(action='show')
assert not lift.collection.hide_render and not dock.collection.hide_render and hidden.collection.hide_render
bpy.ops.scene.luz_edit_set(action='isolate', index=0)
dock_collection = dock.collection
bpy.ops.scene.luz_edit_set(action='remove', index=1)
assert not dock_collection.hide_render

exporter.unregister()
assert not hasattr(bpy.types.Object, 'luz_sounds')
assert not hasattr(bpy.types.Object, 'luz_mechanisms')
assert not hasattr(bpy.types.Object, 'luz_sensor_index')
assert not hasattr(bpy.types.Scene, 'luz_sets')
print('Mechanics authoring fixture passed')
