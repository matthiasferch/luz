import hashlib
import json
import math
import os
import shutil
import struct
import tempfile
import time
import zlib
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

import bmesh
import bpy
import mathutils
from bpy.props import (
    BoolProperty,
    CollectionProperty,
    EnumProperty,
    FloatProperty,
    FloatVectorProperty,
    IntProperty,
    PointerProperty,
    StringProperty,
)
from bpy.types import GizmoGroup, Operator, Panel, PropertyGroup

FLOAT32_MAX = 3.4028234663852886e38
HALF_FLOAT_MAX = 65504.0
ENVIRONMENT_COMPILER_VERSION = 2
export_destination = ContextVar('luz_export_destination', default=None)
MODEL_SCHEMA_PATH = '../../schemas/model.schema.json'
SCENE_SCHEMA_PATH = '../../schemas/scene.schema.json'
FILE_RETRY_DELAYS = (0.01, 0.02, 0.04, 0.08, 0.16)
DEFAULT_ANIMATION_TOLERANCES = {
    'translation': 1e-5,
    'rotation': 5e-5,
    'scale': 1e-5,
}


# ---------------------------------------------------------------------------
# Export logic
# ---------------------------------------------------------------------------

# Coordinate conversion: Blender (X right, Y forward, Z up) -> Engine (X right, Y up, Z forward -Z)
# Maps: X -> X, Y -> -Z, Z -> Y
transformation_matrix = [[1, 0, 0], [0, 0, 1], [0, -1, 0]]


def transform_vector(matrix, vector):
    return (
        matrix[0][0] * vector[0] + matrix[0][1] * vector[1] + matrix[0][2] * vector[2],
        matrix[1][0] * vector[0] + matrix[1][1] * vector[1] + matrix[1][2] * vector[2],
        matrix[2][0] * vector[0] + matrix[2][1] * vector[1] + matrix[2][2] * vector[2],
    )


def ensure_extension(path, extension):
    return path if path.lower().endswith(extension) else bpy.path.ensure_ext(path, extension)


def export_status_path(scene_filepath):
    scene_filepath = ensure_extension(scene_filepath, '.scene.json')
    return scene_filepath[: -len('.scene.json')] + '.export.json'


def retry_file_operation(operation, *arguments):
    for attempt in range(len(FILE_RETRY_DELAYS) + 1):
        try:
            return operation(*arguments)
        except PermissionError as error:
            if getattr(error, 'winerror', None) not in (5, 32, 33) or attempt == len(FILE_RETRY_DELAYS):
                raise
            time.sleep(FILE_RETRY_DELAYS[attempt])


def remove_auxiliary_file(filepath):
    try:
        retry_file_operation(os.remove, filepath)
    except FileNotFoundError:
        pass
    except OSError as error:
        print(f'[luz Export] Could not remove temporary export file {filepath}: {error}')


def write_text_atomic(filepath, content):
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w',
            encoding='utf-8',
            dir=os.path.dirname(os.path.abspath(filepath)),
            prefix=os.path.basename(filepath) + '.',
            suffix='.tmp',
            delete=False,
        ) as output_file:
            temporary_path = output_file.name
            output_file.write(content)
        retry_file_operation(os.replace, temporary_path, filepath)
    finally:
        if temporary_path is not None:
            remove_auxiliary_file(temporary_path)


def write_export_status(scene_filepath, stage, completed=None, total=None):
    scene_filepath = export_destination.get() or scene_filepath
    status = {
        'status': 'exporting',
        'scene': os.path.basename(scene_filepath),
        'stage': stage,
    }
    if completed is not None and total is not None:
        status['completed'] = completed
        status['total'] = total
    try:
        status_directory = os.path.dirname(scene_filepath)
        if status_directory:
            os.makedirs(status_directory, exist_ok=True)
        write_text_atomic(export_status_path(scene_filepath), json.dumps(status, indent=2) + '\n')
    except OSError as error:
        print(f'[luz Export] Could not update export progress for {scene_filepath}: {error}')


def get_base_path(filepath):
    blend_path = bpy.data.filepath
    if blend_path:
        return os.path.dirname(blend_path)
    return os.path.dirname(filepath)


def get_asset_root(filepath):
    directory = Path(filepath).resolve().parent
    return directory.parent if directory.name.lower() in ('scenes', 'entities') else directory


@contextmanager
def stage_export(filepath):
    destination = Path(filepath).resolve()
    root = get_asset_root(destination)
    root.mkdir(parents=True, exist_ok=True)
    token = export_destination.set(str(destination))
    try:
        with tempfile.TemporaryDirectory(prefix='.luz-', dir=root) as directory:
            staging = Path(directory).resolve()
            if staging.parent != root or not staging.name.startswith('.luz-'):
                raise RuntimeError('Invalid export staging directory')
            prepared = staging / 'new'
            output = prepared / destination.relative_to(root)
            output.parent.mkdir(parents=True)
            yield str(output)
            files = sorted(path for path in prepared.rglob('*') if path.is_file() and path != output) + [output]
            published = []
            try:
                for source in files:
                    relative = source.relative_to(prepared)
                    target = root / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    backup = staging / 'old' / relative
                    if target.exists():
                        backup.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(target, backup)
                    retry_file_operation(os.replace, source, target)
                    published.append((target, backup))
            except OSError:
                for target, backup in reversed(published):
                    if backup.exists():
                        retry_file_operation(os.replace, backup, target)
                    else:
                        target.unlink(missing_ok=True)
                raise
    finally:
        export_destination.reset(token)


class TextureCollector:
    def __init__(self, source_directory, output_directory):
        self.source_directory = Path(source_directory).resolve()
        self.output_directory = Path(output_directory).resolve()
        self.paths = {}

    def collect(self, filepath, image):
        identity = (filepath, image.as_pointer() if image else None)
        if identity in self.paths:
            return self.paths[identity]
        source = Path(bpy.path.abspath(filepath, library=image.library if image else None)).resolve()
        packed = image.packed_file if image else None
        if packed:
            contents = bytes(packed.data)
        else:
            if not source.is_file():
                parts = filepath.replace('\\', '/').split('/')
                for index, part in enumerate(parts):
                    if part.lower() not in ('poliigon', 'blendkit', 'textures'):
                        continue
                    candidate = self.source_directory.joinpath(part.lower(), *parts[index + 1 :]).resolve()
                    if candidate.is_relative_to(self.source_directory) and candidate.is_file():
                        source = candidate
                        break
            if not source.is_file():
                raise RuntimeError(
                    f"Texture '{filepath}' is missing; locate it in Blender or pack it into the .blend file"
                )
            contents = source.read_bytes()
        digest = hashlib.sha256(contents).hexdigest()
        target = self.output_directory / 'textures' / 'imported' / (digest + source.suffix.lower())
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(contents)
        if target.suffix.lower() not in {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'}:
            with tempfile.NamedTemporaryFile(dir=self.output_directory, suffix='.png', delete=False) as temporary:
                temporary_path = temporary.name
            try:
                converted = transcode_data_texture(image, str(target), temporary_path) if image else None
                if converted is None:
                    raise RuntimeError(f"Texture '{filepath}' must be converted to a browser-compatible image")
                target.unlink()
                target = target.with_suffix('.luz.png')
                shutil.copyfile(converted, target)
            finally:
                remove_auxiliary_file(temporary_path)
        notice = source.parent / 'LICENSE.txt'
        if notice.is_file():
            shutil.copyfile(notice, target.with_suffix('.LICENSE.txt'))
        relative = target.relative_to(self.output_directory).as_posix()
        self.paths[identity] = relative
        return relative


def round5(value):
    return round(float(value), 5)


def transform_quaternion(quaternion):
    axis_matrix = mathutils.Matrix(transformation_matrix)
    axis_matrix_inv = axis_matrix.transposed()

    rotated = axis_matrix @ quaternion.to_matrix() @ axis_matrix_inv
    rotated.normalize()
    rotated_quat = rotated.to_quaternion()
    return (
        rotated_quat.x,
        rotated_quat.y,
        rotated_quat.z,
        rotated_quat.w,
    )


def convert_transform(matrix_world, label='object'):
    # Convert the complete local matrix, including the scale axes.
    basis = mathutils.Matrix(transformation_matrix).to_4x4()
    matrix = basis @ matrix_world @ basis.inverted()
    location, rotation, scale = matrix.decompose()
    if any(not math.isfinite(value) for row in matrix for value in row) or min(abs(v) for v in scale) < 1e-8:
        raise RuntimeError(f"'{label}' has a singular/non-finite transform; apply or repair its scale before export")
    reconstructed = mathutils.Matrix.LocRotScale(location, rotation, scale)
    error = max(abs(matrix[row][col] - reconstructed[row][col]) for row in range(3) for col in range(3))
    magnitude = max(1.0, max(abs(matrix[row][col]) for row in range(3) for col in range(3)))
    if error > 1e-5 * magnitude:
        raise RuntimeError(
            f"'{label}' has local shear that cannot be represented by TRS (error {error:.6g}); apply the shear to the mesh or change its parenting"
        )
    return {
        'translation': list(location),
        'rotation': [rotation.x, rotation.y, rotation.z, rotation.w],
        'scale': list(scale),
    }


def make_animation_in_place(samples, matrix_to_world):
    axes = matrix_to_world.to_3x3() @ mathutils.Matrix(transformation_matrix).inverted()
    inverse_axes = axes.inverted()
    origin = mathutils.Vector(samples[0]['translation'])
    result = []
    for sample in samples:
        displacement = axes @ (mathutils.Vector(sample['translation']) - origin)
        displacement.x = 0
        displacement.y = 0
        result.append(dict(sample, translation=list(origin + inverse_axes @ displacement)))
    return result


def animation_interpolate(channel, first, second, factor):
    if channel == 'rotation':
        first_rotation = mathutils.Quaternion((first[3], *first[:3]))
        second_rotation = mathutils.Quaternion((second[3], *second[:3]))
        result = first_rotation.slerp(second_rotation, factor)
        return [result.x, result.y, result.z, result.w]
    return [value + (second[index] - value) * factor for index, value in enumerate(first)]


def animation_deviation(channel, actual, expected):
    if channel == 'rotation':
        magnitude = math.sqrt(sum(value * value for value in actual) * sum(value * value for value in expected))
        dot = abs(sum(value * expected[index] for index, value in enumerate(actual))) / magnitude
        return 2 * math.acos(min(1.0, max(0.0, dot)))
    if channel == 'translation':
        return math.sqrt(sum((value - expected[index]) ** 2 for index, value in enumerate(actual)))
    return max(abs(value - expected[index]) for index, value in enumerate(actual))


def reduce_animation_track(times, values, channel, tolerance):
    kept = {0, len(values) - 1}
    pending = [(0, len(values) - 1)]
    while pending:
        first, last = pending.pop()
        span = times[last] - times[first]
        worst_index, worst_deviation = None, tolerance
        for index in range(first + 1, last):
            factor = (times[index] - times[first]) / span
            expected = animation_interpolate(channel, values[first], values[last], factor)
            deviation = animation_deviation(channel, values[index], expected)
            if deviation > worst_deviation:
                worst_index, worst_deviation = index, deviation
        if worst_index is not None:
            kept.add(worst_index)
            pending.extend(((first, worst_index), (worst_index, last)))
    return [{'time': times[index], 'value': values[index]} for index in sorted(kept)]


def build_animation_tracks(samples, sample_rate, tolerances=None):
    duration = (len(samples) - 1) / sample_rate
    times = [index / sample_rate for index in range(len(samples))]
    identities = {'translation': [0, 0, 0], 'rotation': [0, 0, 0, 1], 'scale': [1, 1, 1]}
    tolerances = dict(DEFAULT_ANIMATION_TOLERANCES, **(tolerances or {}))
    if any(not math.isfinite(tolerance) or tolerance < 0 for tolerance in tolerances.values()):
        raise RuntimeError('Animation reduction tolerances must be finite and nonnegative')
    tracks = {}
    for channel in ('translation', 'rotation', 'scale'):
        values = [sample[channel] for sample in samples]
        if all(animation_deviation(channel, value, identities[channel]) <= tolerances[channel] for value in values):
            continue
        tracks[channel] = reduce_animation_track(times, values, channel, tolerances[channel])
    return {'duration': duration, 'tracks': tracks}


def transcode_data_texture(image, source_path, destination=None):
    if str(getattr(image, 'source', '')) != 'FILE':
        return None
    if image_color_space(image, 'sRGB') != 'linear':
        print(f'[luz Export] Cannot automatically transcode color-managed texture: {source_path}')
        return None

    output_path = destination or os.path.splitext(source_path)[0] + '.luz.png'
    if (
        destination is None
        and os.path.isfile(output_path)
        and os.path.getmtime(output_path) >= os.path.getmtime(source_path)
    ):
        return output_path

    scene = bpy.context.scene
    settings = scene.render.image_settings
    previous = (settings.file_format, settings.color_mode, settings.color_depth)
    try:
        settings.file_format = 'PNG'
        settings.color_mode = 'RGBA' if int(getattr(image, 'channels', 4)) >= 4 else 'RGB'
        settings.color_depth = '8'
        image.save_render(output_path, scene=scene)
    except (OSError, RuntimeError) as error:
        print(f'[luz Export] Could not transcode browser texture {source_path}: {error}')
        return None
    finally:
        settings.file_format, settings.color_mode, settings.color_depth = previous

    if not os.path.isfile(output_path):
        return None
    print(f'[luz Export] Transcoded browser-compatible data texture {output_path} from {source_path}')
    return output_path


def normalize_texture_path(path, base_path, image=None):
    tex_path = os.path.abspath(bpy.path.abspath(path))
    base_path = os.path.abspath(base_path)

    try:
        is_project_texture = os.path.normcase(os.path.commonpath((base_path, tex_path))) == os.path.normcase(base_path)
    except ValueError:
        is_project_texture = False

    if not is_project_texture:
        print(f'[luz Export] Skipping texture outside the asset directory: {tex_path}')
        return None

    supported_extensions = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'}
    stem, extension = os.path.splitext(tex_path)
    if not os.path.isfile(tex_path) or extension.lower() not in supported_extensions:
        candidate_stems = [stem.replace('16_', '_'), stem]
        replacement = next(
            (
                candidate_stem + candidate_extension
                for candidate_stem in candidate_stems
                for candidate_extension in ('.png', '.jpg', '.jpeg', '.webp')
                if os.path.isfile(candidate_stem + candidate_extension)
            ),
            None,
        )

        if replacement:
            print(f'[luz Export] Using browser-compatible texture {replacement} instead of {tex_path}')
            tex_path = replacement
        elif os.path.isfile(tex_path) and image is not None:
            replacement = transcode_data_texture(image, tex_path)
            if replacement:
                tex_path = replacement
            else:
                print(f'[luz Export] Skipping unsupported browser texture: {tex_path}')
                return None
        else:
            print(f'[luz Export] Skipping missing or unsupported browser texture: {tex_path}')
            return None

    tex_path = os.path.relpath(tex_path, start=base_path)
    return tex_path.replace('\\', '/')


def image_color_space(image, fallback):
    settings = getattr(image, 'colorspace_settings', None)
    if not settings:
        return fallback

    if bool(getattr(settings, 'is_data', False)):
        return 'linear'

    name = str(getattr(settings, 'name', '')).lower()
    if 'srgb' in name:
        return 'sRGB'
    if any(label in name for label in ('non-color', 'linear', 'raw', 'data')):
        return 'linear'

    return fallback


def find_principled_shader(node_tree):
    outputs = [node for node in node_tree.nodes if node.type == 'OUTPUT_MATERIAL']
    active_outputs = [node for node in outputs if getattr(node, 'is_active_output', False)]

    for output in active_outputs + outputs:
        surface = output.inputs.get('Surface')
        if not surface or not surface.is_linked:
            continue

        pending = [(link.from_node, link.from_socket) for link in surface.links]
        visited = set()
        while pending:
            node, output_socket = pending.pop(0)
            if node in visited:
                continue
            visited.add(node)
            if node.type == 'BSDF_PRINCIPLED':
                return node

            if node.type == 'GROUP' and node.node_tree:
                output_name = getattr(output_socket, 'name', '')
                for group_output in node.node_tree.nodes:
                    if group_output.type != 'GROUP_OUTPUT':
                        continue
                    internal_socket = group_output.inputs.get(output_name)
                    if internal_socket:
                        pending.extend((link.from_node, link.from_socket) for link in internal_socket.links)

            for socket in node.inputs:
                pending.extend((link.from_node, link.from_socket) for link in socket.links)

    return next((node for node in iter_nodes_recursive(node_tree) if node.type == 'BSDF_PRINCIPLED'), None)


def iter_nodes_recursive(node_tree, visited_trees=None):
    visited_trees = visited_trees or set()
    if node_tree in visited_trees:
        return
    visited_trees.add(node_tree)

    for node in node_tree.nodes:
        yield node
        if node.type == 'GROUP' and node.node_tree:
            yield from iter_nodes_recursive(node.node_tree, visited_trees)


def find_upstream_nodes(socket, node_type):
    if not socket or not socket.is_linked:
        return []

    nodes = []
    pending = [(link.from_node, link.from_socket, 0) for link in socket.links]
    visited = set()

    while pending:
        node, output_socket, distance = pending.pop(0)
        if node in visited:
            continue
        visited.add(node)

        if node.type == node_type:
            nodes.append((node, distance))

        if node.type == 'GROUP' and node.node_tree:
            output_name = getattr(output_socket, 'name', '')
            for group_output in node.node_tree.nodes:
                if group_output.type != 'GROUP_OUTPUT':
                    continue
                internal_socket = group_output.inputs.get(output_name)
                if internal_socket:
                    pending.extend((link.from_node, link.from_socket, distance + 1) for link in internal_socket.links)

        for input_socket in node.inputs:
            pending.extend((link.from_node, link.from_socket, distance + 1) for link in input_socket.links)

    return nodes


def find_upstream_images(socket):
    return [(node, distance) for node, distance in find_upstream_nodes(socket, 'TEX_IMAGE') if node.image]


def image_search_text(node):
    image = getattr(node, 'image', None)
    return ' '.join(
        (
            getattr(node, 'name', ''),
            getattr(node, 'label', ''),
            getattr(image, 'name', ''),
            getattr(image, 'filepath', ''),
        )
    ).lower()


def find_image_for_map(node_tree, principled, socket_names, keywords):
    candidates = []
    for socket_name in socket_names:
        socket = principled.inputs.get(socket_name) if principled else None
        candidates.extend(find_upstream_images(socket))

    if candidates:
        candidates.sort(
            key=lambda candidate: (
                not any(keyword in image_search_text(candidate[0]) for keyword in keywords),
                candidate[1],
                candidate[0].name,
            )
        )
        return candidates[0][0].image

    # Some maps, notably ambient occlusion, have no Principled input. In that
    # case use semantic names/labels/file names across the complete node tree.
    named_candidates = [
        node
        for node in iter_nodes_recursive(node_tree)
        if node.type == 'TEX_IMAGE' and node.image and any(keyword in image_search_text(node) for keyword in keywords)
    ]
    named_candidates.sort(
        key=lambda node: (
            next(index for index, keyword in enumerate(keywords) if keyword in image_search_text(node)),
            node.name,
        )
    )
    return named_candidates[0].image if named_candidates else None


def find_normal_map(node_tree, principled):
    normal_socket = principled.inputs.get('Normal') if principled else None
    normal_nodes = find_upstream_nodes(normal_socket, 'NORMAL_MAP')
    normal_nodes.sort(key=lambda candidate: (candidate[1], candidate[0].name))

    for normal, _ in normal_nodes:
        color_images = find_upstream_images(normal.inputs.get('Color'))
        color_images.sort(key=lambda candidate: (candidate[1], candidate[0].name))
        if color_images:
            return color_images[0][0].image

    return find_image_for_map(
        node_tree,
        None,
        (),
        ('normal', 'nrm'),
    )


def find_bump_map(node_tree, principled):
    normal_socket = principled.inputs.get('Normal') if principled else None
    bump_nodes = find_upstream_nodes(normal_socket, 'BUMP')
    bump_nodes.sort(key=lambda candidate: (candidate[1], candidate[0].name))

    for bump, _ in bump_nodes:
        height_images = find_upstream_images(bump.inputs.get('Height'))
        height_images.sort(key=lambda candidate: (candidate[1], candidate[0].name))
        if not height_images:
            continue

        return height_images[0][0].image

    # Some imported materials leave their height images unconnected. Retain the
    # full-tree semantic fallback used for maps without a Principled input.
    image = find_image_for_map(
        node_tree,
        None,
        (),
        ('height', 'displacement', 'disp', 'bump'),
    )
    return image


def determine_alpha_mode(material, has_alpha, has_transparent_closure=False):
    explicit_mode = str(material.get('luz_alpha_mode', '')).lower()
    if explicit_mode in {'opaque', 'mask', 'blend'}:
        return explicit_mode

    if not has_alpha:
        return 'opaque'

    # A Transparent BSDF mixed by a continuous shader factor cannot be
    # represented by luz's binary alpha test. Blender's dithered mode preserves
    # fractional coverage, so use regular alpha blending as the closest WebGL
    # equivalent. Principled/image alpha remains eligible for Mask below, which
    # preserves foliage, grates, and other authored cutouts.
    if has_transparent_closure:
        return 'blend'

    render_method = getattr(material, 'surface_render_method', None)
    if render_method == 'BLENDED':
        return 'blend'
    if render_method == 'DITHERED':
        return 'mask'

    # Blender versions before Surface Render Method used blend_method.
    blend_method = getattr(material, 'blend_method', None)
    if blend_method == 'BLEND':
        return 'blend'
    if blend_method in {'CLIP', 'HASHED'}:
        return 'mask'

    return 'mask'


def determine_alpha_cutoff(material):
    explicit_cutoff = material.get('luz_alpha_cutoff')
    if explicit_cutoff is not None:
        return max(0.0, min(1.0, float(explicit_cutoff)))

    cutoff = float(getattr(material, 'alpha_threshold', 0.5))
    # Blender's Dithered mode commonly reports zero because it does not use a
    # hard cutoff itself. luz approximates dithering with a binary mask, where
    # zero would keep every texel and make the mask ineffective.
    return 0.5 if cutoff <= 0.0 else min(1.0, cutoff)


def socket_value(socket):
    value = getattr(socket, 'default_value', 0.0)
    if isinstance(value, (int, float)):
        result = float(value)
        if not math.isfinite(result):
            raise RuntimeError(f"Socket '{socket.name}' has a non-finite default value")
        return result
    try:
        result = [float(component) for component in list(value)[:4]]
    except TypeError:
        raise RuntimeError(f"Unsupported socket default on '{socket.name}'")
    if not all(math.isfinite(component) for component in result):
        raise RuntimeError(f"Socket '{socket.name}' has a non-finite default value")
    return result


def socket_named(sockets, *names):
    for name in names:
        matches = [socket for socket in sockets if socket.name == name or getattr(socket, 'identifier', None) == name]
        if matches:
            return next((socket for socket in matches if getattr(socket, 'enabled', True)), matches[0])
    return None


def active_group_output(node_tree):
    outputs = [node for node in node_tree.nodes if node.type == 'GROUP_OUTPUT']
    return next((node for node in outputs if getattr(node, 'is_active_output', False)), outputs[0] if outputs else None)


class MaterialGraphBuilder:
    SUPPORTED_PRINCIPLED = {
        'Base Color',
        'Alpha',
        'Normal',
        'Metallic',
        'Roughness',
        'Emission Color',
        'Emission',
        'Emission Strength',
        'Transmission Weight',
        'Transmission',
        'IOR',
        'Specular IOR Level',
        'Specular',
        'Subsurface Weight',
        'Subsurface Scale',
    }

    def __init__(self, material, base_path, available_attributes=None, active_uv_map=None, textures=None):
        self.material = material
        self.base_path = base_path
        self.textures = textures
        self.available_attributes = available_attributes
        self.active_uv_map = active_uv_map
        self.nodes = {}
        self.node_ids = {}
        self.resolving = set()
        self.principled_surfaces = {}
        self.glass_surfaces = set()
        self.missing_attributes_warned = set()
        self.raycast_nodes_warned = set()

    def error(self, node, socket, message):
        socket_name = getattr(socket, 'name', '?')
        raise RuntimeError(f"Material '{self.material.name}', node '{node.name}', socket '{socket_name}': {message}")

    @staticmethod
    def rna_identity(value):
        """Return a stable identity for a Blender RNA value across wrapper objects."""
        as_pointer = getattr(value, 'as_pointer', None)
        return as_pointer() if callable(as_pointer) else id(value)

    def node_id(self, node, group_stack):
        key = (
            self.rna_identity(node),
            tuple(self.rna_identity(group) for group in group_stack),
        )
        if key not in self.node_ids:
            self.node_ids[key] = f'n{len(self.node_ids)}'
        return self.node_ids[key]

    @staticmethod
    def output_name(node, output_socket):
        name = output_socket.name
        if node.type in {'TEX_NOISE', 'TEX_CHECKER', 'TEX_WAVE', 'TEX_GRADIENT'} and name in {'Fac', 'Factor'}:
            return 'Factor'
        return name

    def input(self, socket, group_stack):
        if socket is None:
            return {'value': 0.0}
        if socket.is_linked:
            link = socket.links[0]
            return self.output(link.from_node, link.from_socket, group_stack)
        return {'value': socket_value(socket)}

    def group_input(self, output_socket, group_stack):
        if not group_stack:
            self.error(output_socket.node, output_socket, 'group input is outside a group instance')
        group_node = group_stack[-1]
        external_socket = socket_named(group_node.inputs, output_socket.identifier, output_socket.name)
        if external_socket is None:
            self.error(group_node, output_socket, 'group input has no matching instance socket')
        return self.input(external_socket, group_stack[:-1])

    def group_output(self, node, output_socket, group_stack):
        group_output = active_group_output(node.node_tree)
        if group_output is None:
            self.error(node, output_socket, 'node group has no output node')
        internal_socket = socket_named(group_output.inputs, output_socket.identifier, output_socket.name)
        if internal_socket is None:
            self.error(node, output_socket, 'node group has no matching output socket')
        return self.input(internal_socket, group_stack + (node,))

    def static_menu_value(self, socket, group_stack, resolving=None):
        """Resolve an export-time menu choice through groups and reroutes."""
        if socket is None:
            return None
        if resolving is None:
            resolving = set()
        key = (
            self.rna_identity(socket),
            tuple(self.rna_identity(group) for group in group_stack),
        )
        if key in resolving:
            self.error(socket.node, socket, 'menu selection contains a cycle')
        resolving.add(key)
        try:
            if not socket.is_linked:
                value = getattr(socket, 'default_value', None)
                return value if isinstance(value, str) else None

            link = socket.links[0]
            node, output_socket = link.from_node, link.from_socket
            if node.type == 'REROUTE':
                return self.static_menu_value(node.inputs[0], group_stack, resolving)
            if node.type == 'GROUP_INPUT':
                if not group_stack:
                    self.error(node, output_socket, 'group input is outside a group instance')
                group_node = group_stack[-1]
                external = socket_named(group_node.inputs, output_socket.identifier, output_socket.name)
                if external is None:
                    self.error(group_node, output_socket, 'group input has no matching instance socket')
                return self.static_menu_value(external, group_stack[:-1], resolving)
            if node.type == 'GROUP':
                group_output = active_group_output(node.node_tree)
                internal = (
                    socket_named(group_output.inputs, output_socket.identifier, output_socket.name)
                    if group_output
                    else None
                )
                return self.static_menu_value(internal, group_stack + (node,), resolving)
            return None
        finally:
            resolving.remove(key)

    def image_surface(self, node):
        if not node.image:
            self.error(node, node.outputs[0] if node.outputs else node, 'image texture has no image')
        path = (
            self.textures.collect(node.image.filepath, node.image)
            if self.textures
            else normalize_texture_path(node.image.filepath, self.base_path, node.image)
        )
        if path is None:
            self.error(node, node.outputs[0] if node.outputs else node, 'image is unavailable to the web export')
        tiling = {
            'REPEAT': 'repeat',
            'EXTEND': 'none',
            'CLIP': 'none',
            'MIRROR': 'mirror',
        }.get(str(getattr(node, 'extension', 'REPEAT')), 'repeat')
        filtering = {
            'Closest': 'none',
            'Linear': 'bilinear',
            'Cubic': 'trilinear',
            'Smart': 'trilinear',
        }.get(str(getattr(node, 'interpolation', 'Linear')), 'bilinear')
        return {
            'path': path,
            'format': 'color',
            'colorSpace': image_color_space(node.image, 'sRGB'),
            'tiling': tiling,
            'filtering': filtering,
            'areMipmapsEnabled': filtering == 'trilinear',
        }

    def add_node(self, node, output_socket, group_stack):
        node_type = node.type
        inputs = {}
        properties = {}
        surface = None

        def add(target, *names):
            socket = socket_named(node.inputs, *names)
            if socket is not None:
                inputs[target] = self.input(socket, group_stack)

        if node_type == 'TEX_COORD':
            portable = 'textureCoordinate'
            if output_socket.name not in {'UV', 'Object', 'Generated'}:
                self.error(node, output_socket, 'only UV, Object, and Generated texture coordinates are supported')
        elif node_type == 'UVMAP':
            portable = 'textureCoordinate'
            if output_socket.name != 'UV':
                self.error(node, output_socket, 'only the UV output is supported')
            uv_map = str(getattr(node, 'uv_map', ''))
            if uv_map and self.active_uv_map is not None and uv_map != self.active_uv_map:
                self.error(
                    node,
                    output_socket,
                    f"UV map '{uv_map}' is not the active exported UV map '{self.active_uv_map}'",
                )
            resolved_uv_map = uv_map or self.active_uv_map
            if resolved_uv_map:
                properties = {'uvMap': resolved_uv_map}
        elif node_type == 'NEW_GEOMETRY':
            portable = 'geometry'
            if output_socket.name not in {'Incoming', 'Normal', 'Position'}:
                self.error(node, output_socket, 'only Incoming, Normal, and Position geometry outputs are supported')
        elif node_type == 'TEX_IMAGE':
            portable = 'imageTexture'
            vector_socket = socket_named(node.inputs, 'Vector')
            if vector_socket is not None and vector_socket.is_linked:
                inputs['vector'] = self.input(vector_socket, group_stack)
            surface = self.image_surface(node)
        elif node_type in {'VALUE', 'RGB'}:
            portable = 'value' if node_type == 'VALUE' else 'rgb'
            inputs['value'] = {'value': socket_value(output_socket)}
        elif node_type == 'MAPPING':
            portable = 'mapping'
            vector_type = str(getattr(node, 'vector_type', 'POINT'))
            add('vector', 'Vector')
            add('location', 'Location')
            add('rotation', 'Rotation')
            scale_socket = socket_named(node.inputs, 'Scale')
            if scale_socket is not None:
                if scale_socket.is_linked:
                    inputs['scale'] = self.input(scale_socket, group_stack)
                else:
                    scale = [float(component) for component in list(scale_socket.default_value)[:3]]
                    if any(math.isnan(component) for component in scale):
                        self.error(node, scale_socket, 'scale contains NaN')
                    if any(math.isinf(component) for component in scale):
                        if vector_type != 'TEXTURE':
                            self.error(node, scale_socket, 'scale contains an infinite value')
                        scale = [
                            math.copysign(FLOAT32_MAX, component) if math.isinf(component) else component
                            for component in scale
                        ]
                        print(
                            f"[luz Export] Warning: material '{self.material.name}' Mapping node "
                            f"'{node.name}' uses Blender's infinite Texture scale; clamping it to float32 range"
                        )
                    inputs['scale'] = {'value': scale}
            properties = {'vectorType': vector_type}
        elif node_type == 'MATH':
            portable = 'math'
            if len(node.inputs) > 0:
                inputs['value1'] = self.input(node.inputs[0], group_stack)
            if len(node.inputs) > 1:
                inputs['value2'] = self.input(node.inputs[1], group_stack)
            properties = {'operation': node.operation, 'isClampingEnabled': bool(getattr(node, 'use_clamp', False))}
        elif node_type in {'VECTOR_MATH', 'VECT_MATH'}:
            portable = 'vectorMath'
            if len(node.inputs) > 0:
                inputs['vector1'] = self.input(node.inputs[0], group_stack)
            if node.operation == 'SCALE':
                add('scale', 'Scale')
            elif len(node.inputs) > 1:
                inputs['vector2'] = self.input(node.inputs[1], group_stack)
            properties = {'operation': node.operation}
        elif node_type in {'MIX', 'MIX_RGB'}:
            portable = 'mix'
            add('factor', 'Factor', 'Fac')
            add('a', 'A', 'Color1')
            add('b', 'B', 'Color2')
            properties = {
                'blendType': getattr(node, 'blend_type', 'MIX'),
                'isResultClampingEnabled': bool(getattr(node, 'clamp_result', getattr(node, 'use_clamp', False))),
                'dataType': str(getattr(node, 'data_type', 'RGBA')) if node_type == 'MIX' else 'RGBA',
            }
            if properties['dataType'] not in {'FLOAT', 'VECTOR', 'RGBA'}:
                self.error(node, output_socket, f"Mix data type '{properties['dataType']}' is unsupported")
        elif node_type == 'HUE_SAT':
            portable = 'hueSaturation'
            add('hue', 'Hue')
            add('saturation', 'Saturation')
            add('value', 'Value')
            add('factor', 'Fac')
            add('color', 'Color')
        elif node_type == 'BRIGHTCONTRAST':
            portable = 'brightContrast'
            add('color', 'Color')
            add('bright', 'Bright')
            add('contrast', 'Contrast')
        elif node_type == 'GAMMA':
            portable = 'gamma'
            add('color', 'Color')
            add('gamma', 'Gamma')
        elif node_type == 'INVERT':
            portable = 'invert'
            add('factor', 'Factor', 'Fac')
            add('color', 'Color')
        elif node_type == 'RGBTOBW':
            portable = 'rgbToBW'
            add('color', 'Color')
        elif node_type == 'SEPARATE_COLOR':
            portable = 'separateColor'
            mode = str(getattr(node, 'mode', 'RGB'))
            if mode != 'RGB':
                self.error(node, output_socket, f"Separate Color mode '{mode}' is unsupported")
            add('color', 'Color')
            properties = {'mode': mode}
        elif node_type == 'CLAMP':
            portable = 'clamp'
            clamp_type = str(getattr(node, 'clamp_type', 'MINMAX'))
            if clamp_type != 'MINMAX':
                self.error(node, output_socket, f"Clamp mode '{clamp_type}' is unsupported")
            add('value', 'Value')
            add('minimum', 'Min')
            add('maximum', 'Max')
            properties = {'clampType': clamp_type}
        elif node_type == 'MAP_RANGE':
            portable = 'mapRange'
            data_type = str(getattr(node, 'data_type', 'FLOAT'))
            interpolation = str(getattr(node, 'interpolation_type', 'LINEAR'))
            if data_type != 'FLOAT' or interpolation not in {'LINEAR', 'SMOOTHSTEP'}:
                self.error(
                    node,
                    output_socket,
                    'only linear and smooth-step float Map Range nodes are supported',
                )
            add('value', 'Value')
            add('fromMinimum', 'From Min')
            add('fromMaximum', 'From Max')
            add('toMinimum', 'To Min')
            add('toMaximum', 'To Max')
            properties = {
                'dataType': data_type,
                'interpolation': interpolation,
                'isClampingEnabled': bool(getattr(node, 'clamp', True)),
            }
        elif node_type == 'VALTORGB':
            portable = 'colorRamp'
            add('factor', 'Fac', 'Factor')
            ramp = node.color_ramp
            color_mode = str(getattr(ramp, 'color_mode', 'RGB'))
            elements = sorted(ramp.elements, key=lambda element: element.position)
            # Hue interpolation has no effect when every stop is achromatic:
            # RGB, HSV, and HSL all reduce to interpolation of the same scalar
            # lightness/value plus alpha. Normalize that exact case to luz's
            # RGB ramp instead of rejecting Blender assets which happen to
            # retain HSL/HSV mode for an entirely grayscale ramp.
            is_achromatic = all(
                max(float(component) for component in element.color[:3])
                - min(float(component) for component in element.color[:3])
                <= 1e-6
                for element in elements
            )
            if color_mode != 'RGB' and not is_achromatic:
                self.error(node, output_socket, f"ColorRamp color mode '{color_mode}' is unsupported")
            interpolation = str(getattr(ramp, 'interpolation', 'LINEAR'))
            if interpolation not in {'CONSTANT', 'LINEAR', 'EASE', 'B_SPLINE'}:
                self.error(node, output_socket, f"ColorRamp interpolation '{interpolation}' is unsupported")
            if len(elements) < 2:
                self.error(node, output_socket, 'ColorRamp must have at least two elements')
            for index, element in enumerate(elements):
                inputs[f'position{index}'] = {'value': float(element.position)}
                inputs[f'color{index}'] = {'value': [float(component) for component in element.color]}
            properties = {
                'interpolation': interpolation,
                'elementCount': len(elements),
            }
        elif node_type == 'CURVE_RGB':
            portable = 'rgbCurves'
            add('factor', 'Factor', 'Fac')
            add('color', 'Color')
            mapping = node.mapping
            mapping.update()
            for channel in mapping.curves[:3]:
                points = [(float(point.location[0]), float(point.location[1])) for point in channel.points]
                if len(points) != 2 or any(
                    abs(actual - expected) > 1e-6
                    for point, expected_point in zip(points, ((0.0, 0.0), (1.0, 1.0)))
                    for actual, expected in zip(point, expected_point)
                ):
                    self.error(node, output_socket, 'per-channel RGB curves are unsupported')
            combined = sorted(mapping.curves[3].points, key=lambda point: point.location[0])
            if len(combined) < 2 or len(combined) > 32:
                self.error(node, output_socket, 'combined RGB curve must contain between 2 and 32 points')
            for index, point in enumerate(combined):
                inputs[f'position{index}'] = {'value': float(point.location[0])}
                inputs[f'value{index}'] = {'value': float(point.location[1])}
            properties = {
                'pointCount': len(combined),
                'extensionMode': str(getattr(mapping, 'extend', 'HORIZONTAL')),
            }
        elif node_type == 'SEPXYZ':
            portable = 'separateXYZ'
            add('vector', 'Vector')
        elif node_type == 'COMBXYZ':
            portable = 'combineXYZ'
            add('x', 'X')
            add('y', 'Y')
            add('z', 'Z')
        elif node_type == 'TEX_NOISE':
            portable = 'noiseTexture'
            dimensions = str(getattr(node, 'noise_dimensions', '3D'))
            if dimensions not in {'3D', '4D'}:
                self.error(node, output_socket, f"Noise Texture dimensions '{dimensions}' are unsupported")
            add('vector', 'Vector')
            if dimensions == '4D':
                add('w', 'W')
            add('scale', 'Scale')
            add('detail', 'Detail')
            add('roughness', 'Roughness')
            add('lacunarity', 'Lacunarity')
            add('distortion', 'Distortion')
            properties = {'dimensions': dimensions}
        elif node_type == 'TEX_WAVE':
            portable = 'waveTexture'
            wave_type = str(getattr(node, 'wave_type', 'BANDS'))
            bands_direction = str(getattr(node, 'bands_direction', 'X'))
            rings_direction = str(getattr(node, 'rings_direction', 'X'))
            wave_profile = str(getattr(node, 'wave_profile', 'SIN'))
            if wave_type not in {'BANDS', 'RINGS'}:
                self.error(node, output_socket, f"Wave type '{wave_type}' is unsupported")
            if bands_direction not in {'X', 'Y', 'Z', 'DIAGONAL'}:
                self.error(node, output_socket, f"Wave bands direction '{bands_direction}' is unsupported")
            if rings_direction not in {'X', 'Y', 'Z', 'SPHERICAL'}:
                self.error(node, output_socket, f"Wave rings direction '{rings_direction}' is unsupported")
            if wave_profile != 'SIN':
                self.error(node, output_socket, f"Wave profile '{wave_profile}' is unsupported")
            add('vector', 'Vector')
            add('scale', 'Scale')
            add('distortion', 'Distortion')
            add('detail', 'Detail')
            add('detailScale', 'Detail Scale')
            add('detailRoughness', 'Detail Roughness')
            add('phaseOffset', 'Phase Offset')
            properties = {
                'waveType': wave_type,
                'bandsDirection': bands_direction,
                'ringsDirection': rings_direction,
                'waveProfile': wave_profile,
            }
        elif node_type == 'TEX_GRADIENT':
            portable = 'gradientTexture'
            gradient_type = str(getattr(node, 'gradient_type', 'LINEAR'))
            if gradient_type != 'LINEAR':
                self.error(node, output_socket, f"Gradient type '{gradient_type}' is unsupported")
            add('vector', 'Vector')
            properties = {'gradientType': gradient_type}
        elif node_type == 'AMBIENT_OCCLUSION':
            portable = 'ambientOcclusion'
            add('color', 'Color')
            add('distance', 'Distance')
            normal_socket = socket_named(node.inputs, 'Normal')
            if normal_socket is not None and normal_socket.is_linked:
                inputs['normal'] = self.input(normal_socket, group_stack)
            properties = {
                'inside': bool(getattr(node, 'inside', False)),
                'localOnly': bool(getattr(node, 'only_local', False)),
            }
            print(
                f"[luz Export] Warning: material '{self.material.name}' uses Ambient Occlusion node "
                f"'{node.name}'; luz uses its renderer AO and exports this node as unoccluded"
            )
        elif node_type == 'TEX_CHECKER':
            portable = 'checkerTexture'
            add('vector', 'Vector')
            add('color1', 'Color1')
            add('color2', 'Color2')
            add('scale', 'Scale')
        elif node_type == 'TEX_VORONOI':
            portable = 'voronoiTexture'
            dimensions = str(getattr(node, 'voronoi_dimensions', '3D'))
            feature = str(getattr(node, 'feature', 'F1'))
            distance = str(getattr(node, 'distance', 'EUCLIDEAN'))
            supported_configuration = (
                (
                    dimensions == '3D'
                    and feature == 'F1'
                    and distance in {'EUCLIDEAN', 'MANHATTAN', 'CHEBYCHEV', 'MINKOWSKI'}
                )
                or (dimensions == '3D' and feature == 'DISTANCE_TO_EDGE')
                or (dimensions == '4D' and feature == 'F1' and distance == 'EUCLIDEAN')
                or (dimensions == '4D' and feature == 'DISTANCE_TO_EDGE')
            )
            if not supported_configuration:
                self.error(
                    node,
                    output_socket,
                    f'Voronoi configuration {dimensions}/{feature}/{distance} is unsupported',
                )
            add('vector', 'Vector')
            if dimensions == '4D':
                add('w', 'W')
            add('scale', 'Scale')
            add('randomness', 'Randomness')
            if dimensions == '3D' and distance == 'MINKOWSKI':
                add('exponent', 'Exponent')
            properties = {
                'dimensions': dimensions,
                'feature': feature,
                'distance': distance,
                'isNormalizationEnabled': bool(getattr(node, 'normalize', False)),
            }
        elif node_type == 'FRESNEL':
            portable = 'fresnel'
            add('indexOfRefraction', 'IOR')
            normal_socket = socket_named(node.inputs, 'Normal')
            if normal_socket is not None and normal_socket.is_linked:
                inputs['normal'] = self.input(normal_socket, group_stack)
        elif node_type == 'LAYER_WEIGHT':
            portable = 'layerWeight'
            add('blend', 'Blend')
            normal_socket = socket_named(node.inputs, 'Normal')
            if normal_socket is not None and normal_socket.is_linked:
                inputs['normal'] = self.input(normal_socket, group_stack)
        elif node_type == 'VECTOR_ROTATE':
            portable = 'vectorRotate'
            rotation_type = str(getattr(node, 'rotation_type', 'AXIS_ANGLE'))
            if rotation_type != 'AXIS_ANGLE':
                self.error(node, output_socket, f"Vector Rotate mode '{rotation_type}' is unsupported")
            add('vector', 'Vector')
            add('center', 'Center')
            add('axis', 'Axis')
            add('angle', 'Angle')
            properties = {'isInversionEnabled': bool(getattr(node, 'invert', False))}
        elif node_type == 'NORMAL_MAP':
            portable = 'normalMap'
            space = str(getattr(node, 'space', 'TANGENT'))
            if space not in {'TANGENT', 'OBJECT', 'WORLD'}:
                self.error(node, output_socket, f"Normal Map space '{space}' is unsupported")
            add('strength', 'Strength')
            add('color', 'Color')
            properties = {'space': space}
        elif node_type == 'BUMP':
            portable = 'bump'
            add('strength', 'Strength')
            add('distance', 'Distance')
            add('height', 'Height')
            normal_socket = socket_named(node.inputs, 'Normal')
            if normal_socket is not None and normal_socket.is_linked:
                inputs['normal'] = self.input(normal_socket, group_stack)
            properties = {'isInversionEnabled': bool(getattr(node, 'invert', False))}
        else:
            self.error(node, output_socket, f"unsupported contributing node type '{node_type}'")

        data = {'type': portable}
        if inputs:
            data['inputs'] = inputs
        if properties:
            data['properties'] = properties
        if surface:
            data['surface'] = surface
        return data

    def output(self, node, output_socket, group_stack=()):
        if node.type == 'REROUTE':
            return self.input(node.inputs[0], group_stack)
        if node.type == 'GROUP':
            return self.group_output(node, output_socket, group_stack)
        if node.type == 'GROUP_INPUT':
            return self.group_input(output_socket, group_stack)
        if node.type == 'FRAME':
            self.error(node, output_socket, 'frame nodes cannot produce values')
        if node.type == 'ATTRIBUTE':
            attribute_name = str(getattr(node, 'attribute_name', ''))
            attribute_type = str(getattr(node, 'attribute_type', 'GEOMETRY'))
            if (
                attribute_type == 'GEOMETRY'
                and self.available_attributes is not None
                and attribute_name not in self.available_attributes
            ):
                warning_key = (self.rna_identity(node), attribute_name)
                if warning_key not in self.missing_attributes_warned:
                    print(
                        f"[luz Export] Warning: material '{self.material.name}' Attribute node "
                        f"'{node.name}' references missing geometry attribute '{attribute_name}'; "
                        "exporting Blender's zero default"
                    )
                    self.missing_attributes_warned.add(warning_key)
                return {'value': socket_value(output_socket)}
            self.error(
                node,
                output_socket,
                f"geometry attribute '{attribute_name}' cannot be represented by the luz v1 vertex format",
            )
        if node.type == 'MATERIAL_RAYCAST':
            warning_key = self.rna_identity(node)
            if warning_key not in self.raycast_nodes_warned:
                print(
                    f"[luz Export] Warning: material '{self.material.name}' Raycast node "
                    f"'{node.name}' cannot trace scene geometry in luz material graphs; "
                    "exporting Blender's no-hit result"
                )
                self.raycast_nodes_warned.add(warning_key)
            if output_socket.name == 'Hit Distance':
                return self.input(socket_named(node.inputs, 'Length'), group_stack)
            if output_socket.name in {'Is Hit', 'Self Hit'}:
                return {'value': 0.0}
            if output_socket.name in {'Hit Position', 'Hit Normal'}:
                return {'value': [0.0, 0.0, 0.0]}
            self.error(node, output_socket, 'Raycast attribute outputs are unsupported')

        output_name = self.output_name(node, output_socket)
        key = (
            self.rna_identity(node),
            tuple(self.rna_identity(group) for group in group_stack),
            output_name,
        )
        if key in self.resolving:
            self.error(node, output_socket, 'material graph contains a cycle')
        self.resolving.add(key)
        node_id = self.node_id(node, group_stack)
        if node_id not in self.nodes:
            self.nodes[node_id] = self.add_node(node, output_socket, group_stack)
        self.resolving.remove(key)
        return {'node': node_id, 'output': output_name}

    @staticmethod
    def principled_closure_count(closure):
        if closure is None:
            return 0
        if closure['type'] == 'principled':
            return 1
        if closure['type'] in {'mix', 'add'}:
            return MaterialGraphBuilder.principled_closure_count(
                closure['firstClosure']
            ) + MaterialGraphBuilder.principled_closure_count(closure['secondClosure'])
        return 0

    @staticmethod
    def closure_count(closure, closure_type):
        if closure is None:
            return 0
        if closure['type'] == closure_type:
            return 1
        if closure['type'] in {'mix', 'add'}:
            return MaterialGraphBuilder.closure_count(
                closure['firstClosure'], closure_type
            ) + MaterialGraphBuilder.closure_count(closure['secondClosure'], closure_type)
        return 0

    def surface_closure(self, socket, group_stack=(), allow_unsupported=False):
        if socket is None or not socket.is_linked:
            if allow_unsupported:
                return None
            raise RuntimeError(f"Material '{self.material.name}' has an unlinked shader closure")
        link = socket.links[0]
        node, output_socket = link.from_node, link.from_socket
        if node.type == 'BSDF_PRINCIPLED':
            closure = {'type': 'principled'}
            self.principled_surfaces[id(closure)] = (node, group_stack, closure)
            return closure
        if node.type == 'BSDF_GLASS':
            closure = {'type': 'principled'}
            closure_id = id(closure)
            self.principled_surfaces[closure_id] = (node, group_stack, closure)
            self.glass_surfaces.add(closure_id)
            return closure
        if node.type in {'BSDF_GLOSSY', 'BSDF_ANISOTROPIC'}:
            color = socket_named(node.inputs, 'Color')
            roughness = socket_named(node.inputs, 'Roughness')
            normal = socket_named(node.inputs, 'Normal')
            closure = {
                'type': 'glossy',
                'color': self.input(color, group_stack) if color is not None else {'value': [1.0, 1.0, 1.0, 1.0]},
                'roughness': self.input(roughness, group_stack) if roughness is not None else {'value': 0.0},
            }
            if normal is not None and normal.is_linked:
                normal_input = self.input(normal, group_stack)
                normal_value = normal_input.get('value')
                is_zero_sentinel = (
                    isinstance(normal_value, list)
                    and len(normal_value) >= 3
                    and sum(component * component for component in normal_value[:3]) < 1e-12
                )
                if not is_zero_sentinel:
                    closure['normal'] = normal_input
            return closure
        if node.type == 'BSDF_TRANSPARENT':
            color = socket_named(node.inputs, 'Color')
            return {
                'type': 'transparent',
                'color': self.input(color, group_stack) if color is not None else {'value': [1.0, 1.0, 1.0, 1.0]},
            }
        if node.type == 'EMISSION':
            color = socket_named(node.inputs, 'Color')
            strength = socket_named(node.inputs, 'Strength')
            return {
                'type': 'emission',
                'color': self.input(color, group_stack) if color is not None else {'value': [1.0, 1.0, 1.0, 1.0]},
                'strength': self.input(strength, group_stack) if strength is not None else {'value': 1.0},
            }
        if node.type == 'REROUTE':
            return self.surface_closure(node.inputs[0], group_stack, allow_unsupported)
        if node.type == 'GROUP':
            group_output = active_group_output(node.node_tree)
            internal = (
                socket_named(group_output.inputs, output_socket.identifier, output_socket.name)
                if group_output
                else None
            )
            return self.surface_closure(internal, group_stack + (node,), allow_unsupported)
        if node.type == 'GROUP_INPUT':
            if not group_stack:
                self.error(node, output_socket, 'group input is outside a group instance')
            group_node = group_stack[-1]
            external = socket_named(group_node.inputs, output_socket.identifier, output_socket.name)
            if external is None:
                self.error(group_node, output_socket, 'group input has no matching instance socket')
            return self.surface_closure(external, group_stack[:-1], allow_unsupported)
        if node.type == 'MENU_SWITCH':
            if getattr(node, 'data_type', None) != 'SHADER':
                self.error(node, output_socket, 'only shader Menu Switch closures are supported')
            menu_socket = socket_named(node.inputs, 'Menu')
            selection = self.static_menu_value(menu_socket, group_stack)
            if selection is None:
                self.error(
                    node,
                    menu_socket or output_socket,
                    'shader Menu Switch selection must resolve to a static menu value',
                )
            branch = socket_named(node.inputs, selection)
            if branch is None or branch is menu_socket:
                self.error(node, menu_socket or output_socket, f"Menu Switch has no branch '{selection}'")
            return self.surface_closure(branch, group_stack, allow_unsupported)
        if node.type in {'MIX_SHADER', 'ADD_SHADER'}:
            closure_type = 'mix' if node.type == 'MIX_SHADER' else 'add'
            node_label = 'Mix Shader' if node.type == 'MIX_SHADER' else 'Add Shader'
            shader_inputs = [candidate for candidate in node.inputs if candidate.type == 'SHADER']
            if len(shader_inputs) != 2:
                self.error(node, output_socket, f'{node_label} must have two shader branches')
            closures = [self.surface_closure(candidate, group_stack, True) for candidate in shader_inputs]
            supported = [closure for closure in closures if closure is not None]
            if not supported:
                if allow_unsupported:
                    return None
                self.error(node, output_socket, f'{node_label} has no supported shader branch')
            if len(supported) == 1:
                ignored = [
                    candidate.links[0].from_node
                    for candidate, closure in zip(shader_inputs, closures)
                    if closure is None and candidate.is_linked
                ]
                if ignored:
                    descriptions = ', '.join(f"'{candidate.name}' ({candidate.type})" for candidate in ignored)
                    print(
                        f"[luz Export] Warning: material '{self.material.name}' ignores unsupported "
                        f'{node_label} branch {descriptions}'
                    )
                return supported[0]
            if closure_type == 'add':
                return {
                    'type': 'add',
                    'firstClosure': closures[0],
                    'secondClosure': closures[1],
                }
            factor_socket = socket_named(node.inputs, 'Fac', 'Factor')
            if factor_socket is None:
                factor_socket = node.inputs[0]
            return {
                'type': 'mix',
                'factor': self.input(factor_socket, group_stack),
                'firstClosure': closures[0],
                'secondClosure': closures[1],
            }
        if allow_unsupported:
            return None
        self.error(node, output_socket, f"unsupported contributing shader closure '{node.type}'")

    def volume_closure(self, socket, group_stack=()):
        if socket is None or not socket.is_linked:
            return None

        link = socket.links[0]
        node, output_socket = link.from_node, link.from_socket
        key = (
            'volume',
            self.rna_identity(node),
            self.rna_identity(output_socket),
            tuple(self.rna_identity(group) for group in group_stack),
        )
        if key in self.resolving:
            self.error(node, output_socket, 'material volume graph contains a cycle')
        self.resolving.add(key)
        try:
            if node.type == 'VOLUME_ABSORPTION':
                color = socket_named(node.inputs, 'Color')
                density = socket_named(node.inputs, 'Density')
                return {
                    'type': 'absorption',
                    'color': self.input(color, group_stack) if color is not None else {'value': [1.0, 1.0, 1.0, 1.0]},
                    'density': self.input(density, group_stack) if density is not None else {'value': 0.0},
                }
            if node.type == 'REROUTE':
                return self.volume_closure(node.inputs[0], group_stack)
            if node.type == 'GROUP':
                group_output = active_group_output(node.node_tree)
                internal = (
                    socket_named(group_output.inputs, output_socket.identifier, output_socket.name)
                    if group_output
                    else None
                )
                if internal is None:
                    self.error(node, output_socket, 'node group has no matching volume output socket')
                return self.volume_closure(internal, group_stack + (node,))
            if node.type == 'GROUP_INPUT':
                if not group_stack:
                    self.error(node, output_socket, 'group input is outside a group instance')
                group_node = group_stack[-1]
                external = socket_named(group_node.inputs, output_socket.identifier, output_socket.name)
                if external is None:
                    self.error(group_node, output_socket, 'group input has no matching volume instance socket')
                return self.volume_closure(external, group_stack[:-1])

            self.error(node, output_socket, f"unsupported contributing volume closure '{node.type}'")
        finally:
            self.resolving.remove(key)

    def build(self):
        if not self.material.node_tree:
            color = [float(value) for value in self.material.diffuse_color]
            return (
                {
                    'version': 1,
                    'nodes': {},
                    'outputs': self.default_outputs(color),
                    'surface': {'type': 'principled'},
                },
                False,
                False,
                False,
            )

        outputs = [node for node in self.material.node_tree.nodes if node.type == 'OUTPUT_MATERIAL']
        material_output = next(
            (node for node in outputs if getattr(node, 'is_active_output', False)), outputs[0] if outputs else None
        )
        surface = self.surface_closure(material_output.inputs.get('Surface') if material_output else None)
        volume = self.volume_closure(material_output.inputs.get('Volume') if material_output else None)

        supported = {
            'baseColor': ('Base Color',),
            'alpha': ('Alpha',),
            'normal': ('Normal',),
            'metallic': ('Metallic',),
            'roughness': ('Roughness',),
            'emissionColor': ('Emission Color', 'Emission'),
            'emissionStrength': ('Emission Strength',),
            'transmission': ('Transmission Weight', 'Transmission'),
            'indexOfRefraction': ('IOR',),
            'specularLevel': ('Specular IOR Level', 'Specular'),
            'subsurfaceWeight': ('Subsurface Weight',),
            'subsurfaceScale': ('Subsurface Scale',),
        }
        defaults = self.default_outputs()
        graph_outputs = dict(defaults)
        principled = None
        group_stack = ()
        principled_parameters = {}
        if self.principled_surfaces:
            # Resolve every Principled leaf before adding synthetic nodes. This keeps
            # generated IDs deterministic and prevents them from colliding with IDs
            # assigned while traversing linked inputs.
            for closure_id, (leaf, leaf_stack, _) in self.principled_surfaces.items():
                if closure_id in self.glass_surfaces:
                    color = socket_named(leaf.inputs, 'Color')
                    roughness = socket_named(leaf.inputs, 'Roughness')
                    index_of_refraction = socket_named(leaf.inputs, 'IOR')
                    normal = socket_named(leaf.inputs, 'Normal')
                    parameters = dict(defaults)
                    parameters.update(
                        {
                            'baseColor': self.input(color, leaf_stack)
                            if color is not None
                            else {'value': [1.0, 1.0, 1.0, 1.0]},
                            'normal': self.input(normal, leaf_stack)
                            if normal is not None and normal.is_linked
                            else defaults['normal'],
                            'metallic': {'value': 0.0},
                            'roughness': self.input(roughness, leaf_stack) if roughness is not None else {'value': 0.0},
                            'transmission': {'value': 1.0},
                            'indexOfRefraction': self.input(index_of_refraction, leaf_stack)
                            if index_of_refraction is not None
                            else {'value': 1.5},
                        }
                    )
                else:
                    parameters = {}
                    for target, names in supported.items():
                        socket = socket_named(leaf.inputs, *names)
                        if target == 'normal' and socket is not None and not socket.is_linked:
                            parameters[target] = defaults[target]
                        else:
                            parameters[target] = (
                                self.input(socket, leaf_stack) if socket is not None else defaults[target]
                            )
                principled_parameters[closure_id] = parameters

                supported_inputs = (
                    {'Color', 'Roughness', 'IOR', 'Normal'}
                    if closure_id in self.glass_surfaces
                    else self.SUPPORTED_PRINCIPLED
                )
                for socket in leaf.inputs:
                    if socket.name not in supported_inputs and socket.is_linked:
                        print(
                            f"[luz Export] Warning: material '{self.material.name}' ignores unsupported "
                            f"{leaf.name} input '{socket.name}' from node '{socket.links[0].from_node.name}'"
                        )

            principled, group_stack, _ = next(iter(self.principled_surfaces.values()))

            def add_parameter_mix(factor, first, second, target, path):
                node_id = f'n{len(self.node_ids)}'
                self.node_ids[('principledMix', path, target)] = node_id
                data_type = (
                    'VECTOR'
                    if target == 'normal'
                    else ('RGBA' if target in {'baseColor', 'emissionColor'} else 'FLOAT')
                )
                self.nodes[node_id] = {
                    'type': 'mix',
                    'inputs': {'factor': factor, 'a': first, 'b': second},
                    'properties': {
                        'blendType': 'MIX',
                        'isResultClampingEnabled': False,
                        'dataType': data_type,
                    },
                }
                return {'node': node_id, 'output': 'Result'}

            def flatten_principled(closure, path=()):
                if closure['type'] == 'principled':
                    return {'type': 'principled'}, principled_parameters[id(closure)]
                if closure['type'] not in {'mix', 'add'}:
                    return closure, None

                first_closure, first_parameters = flatten_principled(closure['firstClosure'], path + (0,))
                second_closure, second_parameters = flatten_principled(closure['secondClosure'], path + (1,))
                if first_parameters is not None and second_parameters is not None:
                    if closure['type'] == 'add':
                        raise RuntimeError(
                            f"Material '{self.material.name}' adds multiple Principled BSDF closures "
                            'whose parameters cannot share one luz material sample'
                        )
                    mixed_parameters = {
                        target: add_parameter_mix(
                            closure['factor'], first_parameters[target], second_parameters[target], target, path
                        )
                        for target in supported
                    }
                    if first_closure['type'] == 'principled' and second_closure['type'] == 'principled':
                        return {'type': 'principled'}, mixed_parameters
                    return {
                        'type': 'mix',
                        'factor': closure['factor'],
                        'firstClosure': first_closure,
                        'secondClosure': second_closure,
                    }, mixed_parameters

                flattened = {
                    'type': closure['type'],
                    'firstClosure': first_closure,
                    'secondClosure': second_closure,
                }
                if closure['type'] == 'mix':
                    flattened['factor'] = closure['factor']
                return flattened, first_parameters or second_parameters

            surface, flattened_parameters = flatten_principled(surface)
            if flattened_parameters is not None:
                graph_outputs.update(flattened_parameters)
            if len(self.principled_surfaces) > 1:
                print(
                    f"[luz Export] Warning: material '{self.material.name}' flattens "
                    f'{len(self.principled_surfaces)} mixed Principled BSDF closures into one supported parameter set'
                )

        ao_image = (
            find_image_for_map(
                self.material.node_tree,
                principled,
                (),
                ('ambientocclusion', 'ambient_occlusion', 'occlusion', '_ao', ' ao'),
            )
            if principled is not None
            else None
        )
        if ao_image:
            ao_path = (
                self.textures.collect(ao_image.filepath, ao_image)
                if self.textures
                else normalize_texture_path(ao_image.filepath, self.base_path, ao_image)
            )
            if ao_path:
                node_id = f'n{len(self.node_ids)}'
                self.node_ids[('ambientOcclusion',)] = node_id
                self.nodes[node_id] = {
                    'type': 'imageTexture',
                    'surface': {
                        'path': ao_path,
                        'format': 'color',
                        'colorSpace': image_color_space(ao_image, 'linear'),
                        'tiling': 'repeat',
                        'filtering': 'trilinear',
                        'areMipmapsEnabled': True,
                    },
                }
                graph_outputs['occlusion'] = {'node': node_id, 'output': 'Color'}
            else:
                graph_outputs['occlusion'] = defaults['occlusion']
        else:
            graph_outputs['occlusion'] = defaults['occlusion']

        principled_leaves = [value[:2] for value in self.principled_surfaces.values()]
        alpha_sockets = [socket_named(leaf.inputs, 'Alpha') for leaf, _ in principled_leaves]
        transmission_sockets = [
            socket_named(leaf.inputs, 'Transmission Weight', 'Transmission') for leaf, _ in principled_leaves
        ]
        has_transparent_closure = self.closure_count(surface, 'transparent') > 0
        has_alpha = has_transparent_closure or any(
            socket and (socket.is_linked or float(socket.default_value) < 1.0) for socket in alpha_sockets
        )
        has_transmission = bool(self.glass_surfaces) or any(
            socket and (socket.is_linked or float(socket.default_value) > 0.0) for socket in transmission_sockets
        )
        graph = {
            'version': 1,
            'nodes': self.nodes,
            'outputs': graph_outputs,
            'surface': surface,
        }
        if volume is not None:
            graph['volume'] = volume
        return graph, has_alpha, has_transmission, has_transparent_closure

    @staticmethod
    def default_outputs(base_color=None):
        return {
            'baseColor': {'value': base_color or [0.8, 0.8, 0.8, 1.0]},
            'alpha': {'value': 1.0},
            'normal': {'value': [0.0, 0.0, 1.0]},
            'metallic': {'value': 0.0},
            'roughness': {'value': 0.5},
            'occlusion': {'value': 1.0},
            'emissionColor': {'value': [0.0, 0.0, 0.0, 1.0]},
            'emissionStrength': {'value': 1.0},
            'transmission': {'value': 0.0},
            'indexOfRefraction': {'value': 1.45},
            'specularLevel': {'value': 0.5},
            'subsurfaceWeight': {'value': 0.0},
            'subsurfaceScale': {'value': 0.01},
        }


def extract_material(material, base_path, available_attributes=None, active_uv_map=None, textures=None):
    graph, has_alpha, has_transmission, has_transparent_closure = MaterialGraphBuilder(
        material, base_path, available_attributes, active_uv_map, textures
    ).build()
    material_data = {'graph': graph}
    style = getattr(material, 'luz_stylization', None)
    if style and style.style == 'charcoal':
        material_data['stylization'] = {
            'type': 'charcoal',
            'grainStrength': round5(style.grain_strength),
            'hatchingStrength': round5(style.hatching_strength),
            'hatchingAngle': round5(math.degrees(style.hatching_angle)),
            'contourWidth': round5(style.contour_width),
            'contourIrregularity': round5(style.contour_irregularity),
            'smudgeStrength': round5(style.smudge_strength),
            'glowStrength': round5(style.glow_strength),
            'sparkleStrength': round5(style.sparkle_strength),
        }
    alpha_mode = determine_alpha_mode(material, has_alpha, has_transparent_closure)
    if 'stylization' in material_data and (alpha_mode != 'opaque' or has_transmission):
        raise RuntimeError(f"Material '{material.name}' needs an opaque surface for charcoal stylization")
    if alpha_mode != 'opaque':
        material_data['alphaMode'] = alpha_mode
    if alpha_mode == 'mask':
        material_data['alphaCutoff'] = round5(determine_alpha_cutoff(material))
    if has_transmission:
        material_data['blendMode'] = 'transmissive'

    # Preserve explicitly authored transmission controls even while the graph's
    # transmission input is temporarily zero. This keeps Blender metadata
    # stable while artists iterate, without treating the metadata itself as an
    # instruction to route an opaque material through the transmission pass.
    if has_transmission or 'luz_transmission_depth' in material:
        material_data['transmissionDepth'] = round5(max(0.0, float(material.get('luz_transmission_depth', 0.05))))

    if 'luz_transmission_edge_fade' in material:
        transmission_edge_fade = max(0.0, float(material.get('luz_transmission_edge_fade', 0.0)))
        material_data['transmissionEdgeFade'] = round5(transmission_edge_fade)

    if not has_transmission and ('luz_transmission_depth' in material or 'luz_transmission_edge_fade' in material):
        print(
            f"[luz Export] Warning: material '{material.name}' has transmission metadata "
            'but its exported transmission is zero; the values are preserved but the '
            'material will not use the transmission pass'
        )
    double_sided = material.get('luz_double_sided', False)
    if not isinstance(double_sided, bool):
        raise RuntimeError(f"Material '{material.name}' property 'luz_double_sided' must be a boolean")
    if double_sided:
        material_data['isDoubleSided'] = True
    return material_data


def triangulate_mesh(mesh):
    triangulated_mesh = bmesh.new()
    triangulated_mesh.from_mesh(mesh)
    bmesh.ops.triangulate(triangulated_mesh, faces=triangulated_mesh.faces)
    triangulated_mesh.to_mesh(mesh)
    triangulated_mesh.free()


def camera_tracking_constraint(obj):
    constraints = [constraint for constraint in obj.constraints if not constraint.mute]
    if not constraints:
        return None
    constraint = constraints[-1]
    if (
        constraint.type != 'TRACK_TO'
        or not constraint.target
        or constraint.target == obj
        or constraint.subtarget
        or constraint.track_axis != 'TRACK_NEGATIVE_Z'
        or constraint.up_axis != 'UP_Y'
        or constraint.use_target_z
        or constraint.owner_space != 'WORLD'
        or constraint.target_space != 'WORLD'
        or constraint.influence != 1
    ):
        return None
    animation = obj.animation_data
    if animation:
        actions = [(animation.action, animation.action_slot)]
        for track in animation.nla_tracks:
            for strip in track.strips:
                if strip.type == 'META':
                    return None
                if strip.type == 'CLIP':
                    actions.append((strip.action, strip.action_slot))
        curves = list(animation.drivers)
        for action, slot in actions:
            if action and slot:
                for layer in action.layers:
                    for strip in layer.strips:
                        bag = strip.channelbag(slot)
                        if bag:
                            curves.extend(bag.fcurves)
        if any(curve.data_path.startswith('constraints[') for curve in curves):
            return None
    return constraint


def validate_object_action_dependencies(obj, action, key, tracking_constraint=None):
    dependencies = []
    parent = obj.parent
    while parent:
        dependencies.append(parent)
        parent = parent.parent
    for constraint in obj.constraints:
        if constraint.mute or constraint == tracking_constraint:
            continue
        for prop in constraint.bl_rna.properties:
            if prop.type == 'POINTER':
                target = getattr(constraint, prop.identifier, None)
                if isinstance(target, bpy.types.Object):
                    dependencies.append(target)
    for driver in obj.animation_data.drivers:
        if driver.mute:
            continue
        if driver.data_path not in {
            'location',
            'rotation_euler',
            'rotation_quaternion',
            'rotation_axis_angle',
            'scale',
        }:
            raise RuntimeError(f"'{key}', action '{action.name}': unsupported driven property; use Timeline")
        for variable in driver.driver.variables:
            for target in variable.targets:
                if target.id and target.id != obj:
                    dependencies.append(target.id)
    visited = set()
    while dependencies:
        dependency = dependencies.pop()
        if dependency in visited:
            continue
        visited.add(dependency)
        animation = getattr(dependency, 'animation_data', None)
        if animation and (animation.action or len(animation.nla_tracks) or len(animation.drivers)):
            raise RuntimeError(
                f"'{key}', action '{action.name}': animated dependency '{dependency.name}' requires Timeline export"
            )
        if isinstance(dependency, bpy.types.Object):
            if dependency.parent:
                dependencies.append(dependency.parent)
            for constraint in dependency.constraints:
                if not constraint.mute:
                    dependencies.extend(
                        getattr(constraint, prop.identifier)
                        for prop in constraint.bl_rna.properties
                        if prop.type == 'POINTER'
                        and isinstance(getattr(constraint, prop.identifier, None), bpy.types.Object)
                    )


@contextmanager
def isolated_object_action(context, obj, action, slot):
    frame, subframe = context.scene.frame_current, context.scene.frame_subframe
    states = []
    try:
        for item in bpy.data.objects:
            animation = item.animation_data
            if animation:
                states.append(
                    (
                        item,
                        {
                            channel: tuple(getattr(item, channel))
                            for channel in (
                                'location',
                                'rotation_euler',
                                'rotation_quaternion',
                                'rotation_axis_angle',
                                'scale',
                            )
                        },
                        animation.action,
                        animation.action_slot,
                        animation.use_nla,
                        animation.action_blend_type,
                        animation.action_influence,
                        [(driver, driver.mute) for driver in animation.drivers],
                    )
                )
                animation.action = None
                animation.use_nla = False
                if item != obj:
                    for driver in animation.drivers:
                        driver.mute = True
        animation = obj.animation_data
        animation.action = action
        animation.action_slot = slot
        animation.action_blend_type = 'REPLACE'
        animation.action_influence = 1.0
        context.view_layer.update()
        yield
    finally:
        for item, transforms, previous_action, previous_slot, use_nla, blend_type, influence, drivers in states:
            animation = item.animation_data
            animation.action = previous_action
            if previous_action:
                animation.action_slot = previous_slot
            animation.use_nla = use_nla
            animation.action_blend_type = blend_type
            animation.action_influence = influence
            for driver, mute in drivers:
                driver.mute = mute
            for channel, values in transforms.items():
                setattr(item, channel, values)
        context.scene.frame_set(frame, subframe=subframe)
        context.view_layer.update()


@contextmanager
def isolated_armature_action(context, armature, action, slot):
    animation = armature.animation_data
    previous = (
        animation.action,
        animation.action_slot,
        animation.use_nla,
        animation.action_blend_type,
        animation.action_influence,
    )
    frame, subframe = context.scene.frame_current, context.scene.frame_subframe
    poses = [(bone, bone.matrix_basis.copy()) for bone in armature.pose.bones]
    try:
        animation.action = None
        animation.use_nla = False
        animation.action = action
        animation.action_slot = slot
        animation.action_blend_type = 'REPLACE'
        animation.action_influence = 1.0
        for bone, _ in poses:
            bone.matrix_basis = mathutils.Matrix.Identity(4)
        context.view_layer.update()
        yield
    finally:
        animation.action = None
        animation.action = previous[0]
        if previous[0]:
            animation.action_slot = previous[1]
        animation.use_nla = previous[2]
        animation.action_blend_type = previous[3]
        animation.action_influence = previous[4]
        for bone, matrix in poses:
            bone.matrix_basis = matrix
        context.scene.frame_set(frame, subframe=subframe)
        context.view_layer.update()


class SkeletalExport:
    def __init__(self, obj, depsgraph):
        self.obj = obj
        modifiers = [modifier for modifier in obj.modifiers if modifier.type == 'ARMATURE']
        self.modifier = modifiers[0]
        self.armature = self.modifier.object
        reason = None
        if len(modifiers) != 1:
            reason = 'multiple Armature modifiers'
        elif self.armature is None:
            reason = 'an Armature modifier without an armature'
        elif not self.modifier.show_viewport:
            reason = 'a disabled Armature modifier'
        elif self.modifier.use_deform_preserve_volume:
            reason = 'Preserve Volume'
        elif self.modifier.use_bone_envelopes or not self.modifier.use_vertex_groups:
            reason = 'envelope deformation or disabled vertex groups'
        elif self.modifier.vertex_group:
            reason = 'an Armature modifier vertex-group mask'
        elif obj.data.shape_keys:
            reason = 'shape keys'
        elif any(bone.bbone_segments > 1 for bone in self.armature.data.bones):
            reason = 'segmented B-Bone deformation'
        elif any(
            modifier.show_viewport for modifier in list(obj.modifiers)[list(obj.modifiers).index(self.modifier) + 1 :]
        ):
            reason = 'enabled post-armature modifiers'
        if reason:
            raise RuntimeError(f"'{obj.name}' uses {reason}; disable Export animation for a static snapshot")
        self.offset = self.get_offset(depsgraph)
        self.world_matrix = self.obj.evaluated_get(depsgraph).matrix_world.copy()
        self.bones = []

        def collect(bone):
            self.bones.append(bone)
            for child in sorted(bone.children, key=lambda bone: bone.name):
                collect(child)

        for bone in sorted(
            (bone for bone in self.armature.data.bones if bone.parent is None), key=lambda bone: bone.name
        ):
            collect(bone)
        if not self.bones:
            raise RuntimeError(f"'{obj.name}' has an empty skeleton")
        self.indices = {bone.name: index for index, bone in enumerate(self.bones)}
        self.groups = {
            group.index: self.indices[group.name]
            for group in obj.vertex_groups
            if group.name in self.indices and self.armature.data.bones[group.name].use_deform
        }
        self.samples = {bone.name: [] for bone in self.bones}
        self.reduced_vertices = set()

    def get_offset(self, depsgraph):
        try:
            return (
                self.obj.evaluated_get(depsgraph).matrix_world.inverted()
                @ self.armature.evaluated_get(depsgraph).matrix_world
            )
        except ValueError as error:
            raise RuntimeError(f"'{self.obj.name}' has a singular mesh-to-armature transform") from error

    @contextmanager
    def undeformed(self, context):
        previous = self.modifier.show_viewport
        try:
            self.modifier.show_viewport = False
            context.view_layer.update()
            yield context.evaluated_depsgraph_get()
        finally:
            self.modifier.show_viewport = previous
            context.view_layer.update()

    def influences(self, vertex):
        influences = sorted(
            (
                (self.groups[group.group], float(group.weight))
                for group in vertex.groups
                if group.group in self.groups and group.weight > 0
            ),
            key=lambda item: (-item[1], item[0]),
        )
        if len(influences) > 4:
            self.reduced_vertices.add(vertex.index)
        influences = influences[:4]
        total = sum(weight for _, weight in influences)
        indices = [index for index, _ in influences]
        weights = [weight / total for _, weight in influences]
        return tuple(indices + [0] * (4 - len(indices))), tuple(weights + [0.0] * (4 - len(weights)))

    def skeleton(self):
        basis = mathutils.Matrix(transformation_matrix).to_4x4()
        bones = []
        for bone in self.bones:
            matrix = basis @ self.offset @ bone.matrix_local @ basis.inverted()
            if not all(math.isfinite(value) for row in matrix for value in row) or matrix.determinant() == 0:
                raise RuntimeError(f"'{self.obj.name}', bone '{bone.name}' has an invalid bind matrix")
            bones.append(
                {
                    'name': bone.name,
                    'parent': bone.parent.name if bone.parent else '',
                    'head': list(transform_vector(transformation_matrix, self.offset @ bone.head_local)),
                    'tail': list(transform_vector(transformation_matrix, self.offset @ bone.tail_local)),
                    'bindMatrix': [matrix[row][column] for column in range(4) for row in range(4)],
                }
            )
        return {'bones': bones}

    def sample(self, depsgraph, frame):
        offset = self.get_offset(depsgraph)
        if max(abs(offset[row][column] - self.offset[row][column]) for row in range(4) for column in range(4)) > 1e-5:
            raise RuntimeError(f"'{self.obj.name}' has an animated mesh-to-armature offset at frame {frame}")
        poses = self.armature.evaluated_get(depsgraph).pose.bones
        for bone in self.bones:
            matrix = self.offset @ poses[bone.name].matrix
            if bone.parent:
                matrix = (self.offset @ poses[bone.parent.name].matrix).inverted() @ matrix
            pose = convert_transform(matrix, f'{self.obj.name}, bone {bone.name}, frame {frame}')
            samples = self.samples[bone.name]
            if samples and sum(a * b for a, b in zip(samples[-1]['rotation'], pose['rotation'])) < 0:
                pose['rotation'] = [-value for value in pose['rotation']]
            samples.append(pose)

    def clip(self, sample_rate, tolerances, in_place=False):
        tolerances = dict(DEFAULT_ANIMATION_TOLERANCES, **(tolerances or {}))
        if any(not math.isfinite(value) or value < 0 for value in tolerances.values()):
            raise RuntimeError('Animation reduction tolerances must be finite and nonnegative')
        keyframes = {}
        for name, samples in self.samples.items():
            if in_place and self.armature.data.bones[name].parent is None:
                samples = make_animation_in_place(samples, self.world_matrix)
            times = [index / sample_rate for index in range(len(samples))]
            tracks = {}
            for channel in ('translation', 'rotation', 'scale'):
                values = [pose[channel] for pose in samples]
                tracks[channel] = reduce_animation_track(times, values, channel, tolerances[channel])
            keyframes[name] = tracks
        if self.reduced_vertices:
            print(
                f'[luz Export] {self.obj.name}: reduced {len(self.reduced_vertices)} vertices to their strongest four influences'
            )
        return {'duration': times[-1], 'isAutoplayEnabled': True, 'keyframes': keyframes}


def build_meshes_from_object(obj, depsgraph, apply_modifiers, skeleton=None):
    mesh_obj = obj.evaluated_get(depsgraph) if apply_modifiers else obj
    mesh = mesh_obj.to_mesh()

    try:
        # Tessellation preserves the authored corner normals instead of recalculating them on a triangulated mesh.
        mesh.calc_loop_triangles()

        meshes = {}
        vertices_by_key = {}
        indices_by_key = {}
        vertex_indices_by_key = {}
        material_by_key = {}
        weights_by_key = {}

        material_slots = list(obj.material_slots)

        def mesh_key(polygon):
            mat_name = None
            if material_slots and 0 <= polygon.material_index < len(material_slots):
                mat = material_slots[polygon.material_index].material
                if mat:
                    mat_name = mat.name
            key = mat_name or f'{obj.name}_mat{polygon.material_index}'
            return key, mat_name

        for triangle in mesh.loop_triangles:
            polygon = mesh.polygons[triangle.polygon_index]
            key, mat_name = mesh_key(polygon)
            vertices = vertices_by_key.setdefault(key, [])
            indices = indices_by_key.setdefault(key, [])
            vertex_indices = vertex_indices_by_key.setdefault(key, {})
            if mat_name and key not in material_by_key:
                material_by_key[key] = mat_name

            for loop_index in triangle.loops:
                vertex = mesh.vertices[mesh.loops[loop_index].vertex_index]

                position = transform_vector(transformation_matrix, vertex.co)
                normal = transform_vector(transformation_matrix, mesh.corner_normals[loop_index].vector)

                if mesh.uv_layers.active is not None:
                    texture_coordinates = mesh.uv_layers.active.data[loop_index].uv
                else:
                    texture_coordinates = (0.0, 0.0)

                emitted_vertex = (
                    float(position[0]),
                    float(position[1]),
                    float(position[2]),
                    float(normal[0]),
                    float(normal[1]),
                    float(normal[2]),
                    float(texture_coordinates[0]),
                    float(texture_coordinates[1]),
                )
                influences = skeleton.influences(vertex) if skeleton else None
                vertex_key = (emitted_vertex, influences)
                vertex_index = vertex_indices.get(vertex_key)
                if vertex_index is None:
                    vertex_index = len(vertices)
                    vertex_indices[vertex_key] = vertex_index
                    vertices.append(emitted_vertex)
                    if influences:
                        weights_by_key.setdefault(key, []).append(
                            {'vertex': vertex_index, 'indices': influences[0], 'weights': influences[1]}
                        )
                indices.append(vertex_index)

    finally:
        mesh_obj.to_mesh_clear()

    for key, verts in vertices_by_key.items():
        if not verts:
            continue

        mesh_data = {
            'topology': 'triangles',
            '_vertex_data': verts,
            '_index_data': indices_by_key[key],
            'boundingBox': {
                'minimum': [min(vertex[axis] for vertex in verts) for axis in range(3)],
                'maximum': [max(vertex[axis] for vertex in verts) for axis in range(3)],
            },
        }

        if key in material_by_key:
            mesh_data['material'] = material_by_key[key]
        if skeleton:
            mesh_data['weights'] = weights_by_key[key]

        meshes[key] = mesh_data

    return meshes


def mesh_attribute_info_from_object(obj, depsgraph, apply_modifiers):
    mesh_obj = obj.evaluated_get(depsgraph) if apply_modifiers else obj
    mesh = mesh_obj.to_mesh()
    try:
        active_uv_map = mesh.uv_layers.active.name if mesh.uv_layers.active is not None else None
        return {attribute.name for attribute in mesh.attributes}, active_uv_map
    finally:
        mesh_obj.to_mesh_clear()


def build_model_from_object(obj, depsgraph, apply_modifiers, base_path, skeleton=None, textures=None):
    materials = {}
    meshes = {}
    available_attributes, active_uv_map = mesh_attribute_info_from_object(obj, depsgraph, apply_modifiers)

    for material_slot in obj.material_slots:
        mat = material_slot.material
        if not mat or mat.name in materials:
            continue
        materials[mat.name] = extract_material(mat, base_path, available_attributes, active_uv_map, textures)

    meshes.update(build_meshes_from_object(obj, depsgraph, apply_modifiers, skeleton))

    model_data = {
        '$schema': MODEL_SCHEMA_PATH,
        'type': 'model',
        'materials': materials,
        'meshes': meshes,
    }

    if not obj.visible_shadow:
        model_data['isShadowCaster'] = False

    return model_data


def determine_model_component_path(model_filepath):
    normalized = os.path.normpath(model_filepath)
    marker = os.sep + 'assets' + os.sep
    if marker in normalized:
        subpath = normalized.split(marker, 1)[1]
        return './assets/' + subpath.replace('\\', '/')
    return os.path.basename(model_filepath)


def preserve_existing_filename_case(path):
    """Use the exact on-disk spelling of an existing case-insensitive match.

    Windows accepts a case-only object rename without changing the directory
    entry. Webpack's in-memory filesystem is case-sensitive, so scene URLs must
    match the spelling copied from disk.
    """
    directory = os.path.dirname(path) or os.curdir
    desired_name = os.path.basename(path)
    if not os.path.isdir(directory):
        return path

    entries = [entry.name for entry in os.scandir(directory) if entry.is_file()]
    if desired_name in entries:
        return path

    matches = [name for name in entries if name.casefold() == desired_name.casefold()]
    if len(matches) > 1:
        raise RuntimeError(f"Multiple files in '{directory}' differ only by case from '{desired_name}'")
    return os.path.join(directory, matches[0]) if matches else path


def indent_block(text, spaces):
    prefix = ' ' * spaces
    return text.replace('\n', '\n' + prefix)


def align4(data):
    while len(data) % 4:
        data.append(0)


def write_geometry_file(model_path, model_data):
    geometry_path = model_path[: -len('.model.json')] + '.geometry'
    binary = bytearray(16)

    for mesh_data in model_data.get('meshes', {}).values():
        vertices = mesh_data.pop('_vertex_data')
        indices = mesh_data.pop('_index_data')

        align4(binary)
        vertex_offset = len(binary)
        for vertex in vertices:
            binary.extend(struct.pack('<8f', *vertex))

        mesh_data['vertices'] = {
            'byteOffset': vertex_offset,
            'count': len(vertices),
            'byteStride': 32,
            'attributes': {
                'position': {'format': 'float32x3', 'byteOffset': 0},
                'normal': {'format': 'float32x3', 'byteOffset': 12},
                'textureCoordinates': {'format': 'float32x2', 'byteOffset': 24},
            },
        }

        align4(binary)
        index_offset = len(binary)
        index_format = 'uint16' if max(indices, default=0) <= 0xFFFF else 'uint32'
        pack_format = '<H' if index_format == 'uint16' else '<I'
        for index in indices:
            binary.extend(struct.pack(pack_format, index))

        mesh_data['indices'] = {
            'byteOffset': index_offset,
            'count': len(indices),
            'format': index_format,
        }

    struct.pack_into('<4sHHII', binary, 0, b'LUZG', 1, 0, len(binary), 0)
    with open(geometry_path, 'wb') as geometry_file:
        geometry_file.write(binary)

    model_data['geometry'] = {
        'uri': os.path.basename(geometry_path),
        'byteLength': len(binary),
    }


def write_model_file(model_path, model_data):
    try:
        model_json = json.dumps(model_data, indent=2, allow_nan=False)
    except ValueError as error:
        raise RuntimeError(f"Model '{os.path.basename(model_path)}' contains a non-finite JSON value") from error
    with open(model_path, 'w', encoding='utf-8') as f:
        f.write(model_json)
        f.write('\n')


def write_animation_files(model_path, model_data):
    directory = os.path.join(os.path.dirname(os.path.dirname(model_path)), 'animations')
    references = {}
    for name, clip in model_data.get('animations', {}).items():
        document = {'type': 'skeletalAnimation', 'schemaVersion': 1, **clip}
        canonical = json.dumps(document, sort_keys=True, separators=(',', ':'), allow_nan=False)
        digest = hashlib.sha256(canonical.encode('utf-8')).hexdigest()
        path = os.path.join(directory, digest + '.animation.json')
        os.makedirs(directory, exist_ok=True)
        document = {'$schema': '../../schemas/skeletal-animation.schema.json', **document}
        contents = json.dumps(document, indent=2, allow_nan=False) + '\n'
        if not os.path.isfile(path):
            write_text_atomic(path, contents)
        else:
            with open(path, encoding='utf-8') as existing:
                if json.load(existing) != document:
                    raise RuntimeError(f"Animation content does not match its digest: '{path}'")
        references[name] = document_reference(path, model_path)
    if 'animations' in model_data:
        model_data['animations'] = references


def linked_node(socket):
    if socket is None or not socket.is_linked:
        return None, None
    link = socket.links[0]
    node, output = link.from_node, link.from_socket
    while node.type == 'REROUTE':
        if not node.inputs or not node.inputs[0].is_linked:
            return None, None
        link = node.inputs[0].links[0]
        node, output = link.from_node, link.from_socket
    return node, output


def environment_world_source(world):
    if world is None or not getattr(world, 'use_nodes', False) or world.node_tree is None:
        return None

    outputs = [node for node in world.node_tree.nodes if node.type == 'OUTPUT_WORLD']
    output = next(
        (node for node in outputs if getattr(node, 'is_active_output', False)),
        outputs[0] if outputs else None,
    )
    if output is None:
        return None

    background, background_output = linked_node(socket_named(output.inputs, 'Surface'))
    if background is None:
        return None
    if background.type != 'BACKGROUND':
        raise RuntimeError(
            f"World '{world.name}', node '{background.name}', socket '{background_output.name}': "
            'exported environments must use a Background shader'
        )

    color_socket = socket_named(background.inputs, 'Color')
    environment, environment_output = linked_node(color_socket)
    is_sky_visible = True
    is_diffuse_enabled = True
    if environment is None:
        return None
    if environment.type == 'MIX_RGB' and environment.blend_type == 'MIX':
        factor, factor_output = linked_node(environment.inputs[0])
        if factor and factor.type == 'LIGHT_PATH' and factor_output.name in ('Is Camera Ray', 'Is Glossy Ray'):
            image_index = 1 if factor_output.name == 'Is Camera Ray' else 2
            black_socket = environment.inputs[3 - image_index]
            if not black_socket.is_linked and all(abs(value) < 1e-6 for value in black_socket.default_value[:3]):
                is_sky_visible = False
                is_diffuse_enabled = factor_output.name == 'Is Camera Ray'
                environment, environment_output = linked_node(environment.inputs[image_index])
    if environment is None:
        raise RuntimeError(f"World '{world.name}': no environment texture is linked")
    if environment.type != 'TEX_ENVIRONMENT':
        raise RuntimeError(
            f"World '{world.name}', node '{environment.name}', socket '{environment_output.name}': "
            'bake the contributing World color graph to an EXR or HDR Environment Texture first'
        )
    if str(getattr(environment, 'projection', 'EQUIRECTANGULAR')) != 'EQUIRECTANGULAR':
        raise RuntimeError(
            f"World '{world.name}', node '{environment.name}': only equirectangular environments are supported"
        )
    if environment.image is None:
        raise RuntimeError(f"World '{world.name}', node '{environment.name}': no environment image is selected")

    source_path = os.path.abspath(bpy.path.abspath(environment.image.filepath, library=environment.image.library))
    packed = environment.image.packed_file
    if not packed and not os.path.isfile(source_path):
        raise RuntimeError(f"World '{world.name}', node '{environment.name}': environment image is unavailable")
    if os.path.splitext(source_path)[1].lower() not in {'.exr', '.hdr'}:
        raise RuntimeError(
            f"World '{world.name}', node '{environment.name}': use an EXR or HDR image for image-based lighting"
        )

    strength_socket = socket_named(background.inputs, 'Strength')
    if strength_socket is not None and strength_socket.is_linked:
        raise RuntimeError(
            f"World '{world.name}', node '{background.name}', socket 'Strength': linked strength is unsupported"
        )
    strength = max(0.0, socket_value(strength_socket)) if strength_socket is not None else 1.0

    rotation = 0.0
    vector_socket = socket_named(environment.inputs, 'Vector')
    coordinate, coordinate_output = linked_node(vector_socket)
    if coordinate is not None and coordinate.type == 'MAPPING':
        location = socket_value(socket_named(coordinate.inputs, 'Location'))
        scale = socket_value(socket_named(coordinate.inputs, 'Scale'))
        mapping_rotation = socket_value(socket_named(coordinate.inputs, 'Rotation'))
        if any(abs(value) > 1e-6 for value in location) or any(abs(value - 1.0) > 1e-6 for value in scale):
            raise RuntimeError(
                f"World '{world.name}', node '{coordinate.name}': environment Mapping location and scale must remain unchanged"
            )
        if abs(mapping_rotation[0]) > 1e-6 or abs(mapping_rotation[1]) > 1e-6:
            raise RuntimeError(
                f"World '{world.name}', node '{coordinate.name}': only Z-axis environment rotation is supported"
            )
        # Blender rotates around Z; luz rotates its Y-up environment in the
        # opposite sampling direction.
        rotation = -float(mapping_rotation[2])
        coordinate, coordinate_output = linked_node(socket_named(coordinate.inputs, 'Vector'))

    if coordinate is not None and (
        coordinate.type != 'TEX_COORD' or coordinate_output.name not in {'Generated', 'Normal'}
    ):
        raise RuntimeError(
            f"World '{world.name}', node '{coordinate.name}', socket '{coordinate_output.name}': "
            'Environment Texture coordinates must come from Generated/Normal coordinates, optionally through Mapping'
        )

    return {
        'image': environment.image,
        'sourcePath': source_path,
        'strength': strength,
        'rotation': rotation,
        'digest': hashlib.sha256(bytes(packed.data) if packed else Path(source_path).read_bytes()).hexdigest(),
        'isSkyVisible': {'auto': is_sky_visible, 'environment': True, 'black': False, 'image': False}[
            world.get('luz_background_mode', 'auto')
        ],
        'isDiffuseLightingEnabled': {'auto': is_diffuse_enabled, 'enabled': True, 'disabled': False}[
            world.get('luz_diffuse_mode', 'auto')
        ],
    }


def environment_size(world, key, default, minimum, maximum):
    value = int(world.get(key, default))
    value = max(minimum, min(maximum, value))
    # KTX mip chains and cubemap filtering are simplest and deterministic at
    # power-of-two dimensions.
    return 1 << round(math.log2(value))


def cube_directions(numpy, size):
    coordinate = (numpy.arange(size, dtype=numpy.float32) + 0.5) * (2.0 / size) - 1.0
    horizontal, vertical = numpy.meshgrid(coordinate, coordinate)
    one = numpy.ones_like(horizontal)
    faces = numpy.stack(
        [
            numpy.stack([one, -vertical, -horizontal], axis=-1),
            numpy.stack([-one, -vertical, horizontal], axis=-1),
            numpy.stack([horizontal, one, vertical], axis=-1),
            numpy.stack([horizontal, -one, -vertical], axis=-1),
            numpy.stack([horizontal, -vertical, one], axis=-1),
            numpy.stack([-horizontal, -vertical, -one], axis=-1),
        ]
    )
    return faces / numpy.linalg.norm(faces, axis=-1, keepdims=True)


def sample_equirectangular(numpy, pixels, directions):
    # Convert luz (X right, Y up, Z forward) back to Blender (X right, Y
    # forward, Z up) before sampling Blender's equirectangular image.
    blender_x = directions[..., 0]
    blender_y = -directions[..., 2]
    blender_z = directions[..., 1]
    u = numpy.mod(numpy.arctan2(blender_y, blender_x) / (2.0 * math.pi) + 0.5, 1.0)
    v = numpy.arcsin(numpy.clip(blender_z, -1.0, 1.0)) / math.pi + 0.5

    height, width = pixels.shape[:2]
    x = u * width - 0.5
    y = numpy.clip(v * height - 0.5, 0.0, height - 1.0)
    x0 = numpy.floor(x).astype(numpy.int64) % width
    x1 = (x0 + 1) % width
    y0 = numpy.floor(y).astype(numpy.int64)
    y1 = numpy.minimum(y0 + 1, height - 1)
    tx = (x - numpy.floor(x))[..., None]
    ty = (y - numpy.floor(y))[..., None]
    lower = pixels[y0, x0] * (1.0 - tx) + pixels[y0, x1] * tx
    upper = pixels[y1, x0] * (1.0 - tx) + pixels[y1, x1] * tx
    return lower * (1.0 - ty) + upper * ty


def tangent_basis(numpy, normals):
    alternate = numpy.zeros_like(normals)
    alternate[..., 2] = 1.0
    poles = numpy.abs(normals[..., 2]) >= 0.999
    alternate[poles] = (1.0, 0.0, 0.0)
    tangent = numpy.cross(alternate, normals)
    tangent /= numpy.maximum(numpy.linalg.norm(tangent, axis=-1, keepdims=True), 1e-8)
    return tangent, numpy.cross(normals, tangent)


def hammersley(index, count):
    bits = index
    inverse = 0.0
    fraction = 0.5
    while bits:
        inverse += (bits & 1) * fraction
        bits >>= 1
        fraction *= 0.5
    return (index + 0.5) / count, inverse


def prefilter_radiance(numpy, source, size, sample_count):
    mip_count = int(math.log2(size)) + 1
    levels = []
    for level in range(mip_count):
        level_size = max(1, size >> level)
        normals = cube_directions(numpy, level_size)
        roughness = level / max(1, mip_count - 1)
        if level == 0:
            levels.append(sample_equirectangular(numpy, source, normals))
            continue

        tangent, bitangent = tangent_basis(numpy, normals)
        accumulated = numpy.zeros(normals.shape, dtype=numpy.float32)
        total_weight = numpy.zeros(normals.shape[:-1] + (1,), dtype=numpy.float32)
        alpha = max(roughness * roughness, 1e-4)
        for sample in range(sample_count):
            xi_x, xi_y = hammersley(sample, sample_count)
            phi = 2.0 * math.pi * xi_x
            cosine = math.sqrt((1.0 - xi_y) / (1.0 + (alpha * alpha - 1.0) * xi_y))
            sine = math.sqrt(max(0.0, 1.0 - cosine * cosine))
            half_vector = tangent * (math.cos(phi) * sine) + bitangent * (math.sin(phi) * sine) + normals * cosine
            light = 2.0 * numpy.sum(normals * half_vector, axis=-1, keepdims=True) * half_vector - normals
            light /= numpy.maximum(numpy.linalg.norm(light, axis=-1, keepdims=True), 1e-8)
            weight = numpy.maximum(numpy.sum(normals * light, axis=-1, keepdims=True), 0.0)
            accumulated += sample_equirectangular(numpy, source, light) * weight
            total_weight += weight
        levels.append(accumulated / numpy.maximum(total_weight, 1e-6))
    return levels


def convolve_irradiance(numpy, source, size, sample_count):
    normals = cube_directions(numpy, size)
    tangent, bitangent = tangent_basis(numpy, normals)
    accumulated = numpy.zeros(normals.shape, dtype=numpy.float32)
    for sample in range(sample_count):
        xi_x, xi_y = hammersley(sample, sample_count)
        phi = 2.0 * math.pi * xi_x
        radius = math.sqrt(xi_y)
        local_x = math.cos(phi) * radius
        local_y = math.sin(phi) * radius
        local_z = math.sqrt(max(0.0, 1.0 - xi_y))
        direction = tangent * local_x + bitangent * local_y + normals * local_z
        accumulated += sample_equirectangular(numpy, source, direction)
    return accumulated * (math.pi / sample_count)


def write_environment_ktx(path, levels):
    import numpy

    size = int(levels[0].shape[1])
    temporary_path = path + '.tmp'
    with open(temporary_path, 'wb') as output:
        output.write(b'\xabKTX 11\xbb\r\n\x1a\n')
        output.write(
            struct.pack(
                '<13I',
                0x04030201,
                0x140B,
                2,
                0x1908,
                0x881A,
                0x1908,
                size,
                size,
                0,
                0,
                6,
                len(levels),
                0,
            )
        )
        for level in levels:
            rgb = numpy.nan_to_num(level, nan=0.0, posinf=HALF_FLOAT_MAX, neginf=0.0)
            rgb = numpy.clip(rgb, 0.0, HALF_FLOAT_MAX)
            alpha = numpy.ones(rgb.shape[:-1] + (1,), dtype=numpy.float32)
            rgba = numpy.concatenate([rgb, alpha], axis=-1).astype('<f2', copy=False)
            face_size = rgba[0].nbytes
            output.write(struct.pack('<I', face_size))
            for face in range(6):
                output.write(rgba[face].tobytes(order='C'))
                output.write(b'\0' * ((-face_size) % 4))
    os.replace(temporary_path, path)


def compile_environment(world, source, output_dir, *, include_sky=True):
    import hashlib

    import numpy

    sky_size = environment_size(world, 'luz_environment_sky_size', 256, 16, 2048) if include_sky else 0
    radiance_size = environment_size(world, 'luz_environment_radiance_size', 256, 16, 1024)
    irradiance_size = environment_size(world, 'luz_environment_irradiance_size', 64, 8, 256)
    sample_count = max(8, min(256, int(world.get('luz_environment_samples', 64))))
    settings = {
        'version': ENVIRONMENT_COMPILER_VERSION,
        'source': source['digest'],
        'strength': source['strength'],
        'skySize': sky_size,
        'radianceSize': radiance_size,
        'irradianceSize': irradiance_size,
        'samples': sample_count,
    }
    fingerprint = hashlib.sha256(json.dumps(settings, sort_keys=True, allow_nan=False).encode('utf-8')).hexdigest()
    output_dir = os.path.join(output_dir, fingerprint)
    cache_path = os.path.join(output_dir, 'environment-cache.json')
    outputs = {
        'black': os.path.join(output_dir, 'black.ktx'),
        'radiance': os.path.join(output_dir, 'radiance.ktx'),
        'irradiance': os.path.join(output_dir, 'irradiance.ktx'),
    }
    if include_sky:
        outputs['sky'] = os.path.join(output_dir, 'sky.ktx')
    if os.path.isfile(cache_path) and all(os.path.isfile(path) for path in outputs.values()):
        try:
            with open(cache_path, encoding='utf-8') as cache_file:
                if json.load(cache_file).get('fingerprint') == fingerprint:
                    print(f"[luz Export] Reusing compiled environment '{world.name}'")
                    return outputs
        except (OSError, ValueError, AttributeError):
            pass

    image = source['image']
    width, height = (int(value) for value in image.size)
    channels = int(image.channels)
    if width <= 0 or height <= 0 or channels < 3:
        raise RuntimeError(f"World '{world.name}': environment image has no RGB pixel data")
    flat_pixels = numpy.empty(width * height * channels, dtype=numpy.float32)
    image.pixels.foreach_get(flat_pixels)
    pixels = flat_pixels.reshape((height, width, channels))[..., :3]
    pixels = numpy.maximum(pixels * float(source['strength']), 0.0)

    os.makedirs(output_dir, exist_ok=True)
    print(
        f"[luz Export] Compiling environment '{world.name}' "
        f'({sky_size}px sky, {radiance_size}px radiance, {irradiance_size}px irradiance)'
    )
    if include_sky:
        sky = sample_equirectangular(numpy, pixels, cube_directions(numpy, sky_size))
        write_environment_ktx(outputs['sky'], [sky])
    radiance = prefilter_radiance(numpy, pixels, radiance_size, sample_count)
    irradiance = convolve_irradiance(numpy, pixels, irradiance_size, sample_count)
    write_environment_ktx(outputs['radiance'], radiance)
    write_environment_ktx(outputs['irradiance'], [irradiance])
    write_environment_ktx(outputs['black'], [numpy.zeros((6, 1, 1, 3), dtype=numpy.float32)])
    notice = Path(source['sourcePath']).parent / 'LICENSE.txt'
    if notice.is_file():
        shutil.copyfile(notice, Path(output_dir) / 'LICENSE.txt')

    cache_data = {'fingerprint': fingerprint, 'settings': settings}
    with open(cache_path + '.tmp', 'w', encoding='utf-8') as cache_file:
        cache_file.write(json.dumps(cache_data, indent=2, allow_nan=False))
        cache_file.write('\n')
    os.replace(cache_path + '.tmp', cache_path)
    return outputs


def export_world_environment(world, scene_filepath, textures=None):
    settings = getattr(world, 'luz', None)
    is_viewport = settings is not None and settings.background_mode == 'image'
    source = environment_world_source(world)
    if source is None and not is_viewport:
        return None

    scene_dir = os.path.dirname(export_destination.get() or scene_filepath)
    environment_root = (
        os.path.join(os.path.dirname(scene_dir), 'environments')
        if os.path.basename(scene_dir).lower() == 'scenes'
        else os.path.join(scene_dir, 'environments')
    )
    safe_name = (
        ''.join(character if character.isalnum() or character in '._-' else '_' for character in world.name).strip('._')
        or 'environment'
    )
    output_dir = os.path.join(environment_root, safe_name)

    def relative(path):
        value = os.path.relpath(path, scene_dir).replace(os.sep, '/')
        return value if value.startswith('.') else './' + value

    background = {}
    if is_viewport:
        image = settings.background_image
        if not image:
            raise RuntimeError(f"World '{world.name}': select a background image before exporting")
        if not textures:
            textures = TextureCollector(get_base_path(scene_filepath), get_asset_root(scene_filepath))
        asset = textures.collect(image.filepath, image)
        background = {
            'sky': relative(get_asset_root(export_destination.get() or scene_filepath) / asset),
            'projection': 'viewport',
            'fit': settings.background_fit,
            'intensity': settings.background_intensity,
        }
    if source is None:
        import numpy

        # A standalone image supplies no incident light.
        black = get_asset_root(scene_filepath) / 'environments' / safe_name / 'black.ktx'
        black.parent.mkdir(parents=True, exist_ok=True)
        write_environment_ktx(str(black), [numpy.zeros((6, 1, 1, 3), dtype=numpy.float32)])
        path = relative(os.path.join(output_dir, 'black.ktx'))
        return {**background, 'radiance': path, 'irradiance': path}

    outputs = compile_environment(world, source, output_dir, include_sky=not is_viewport)
    if not is_viewport:
        background['sky'] = relative(outputs['sky'] if source['isSkyVisible'] else outputs['black'])
    return {
        **background,
        'radiance': relative(outputs['radiance']),
        'irradiance': relative(outputs['irradiance'] if source['isDiffuseLightingEnabled'] else outputs['black']),
        'rotation': source['rotation'],
    }


def build_colliders_from_object(obj, depsgraph, apply_modifiers, include_all_faces=False):
    mesh_obj = obj.evaluated_get(depsgraph) if apply_modifiers else obj
    mesh = mesh_obj.to_mesh()
    mesh.transform(obj.evaluated_get(depsgraph).matrix_world)

    attr = mesh.attributes.get('is_collider')
    if not include_all_faces and (not attr or attr.domain != 'FACE'):
        mesh_obj.to_mesh_clear()
        return []

    collider_polys = []

    for poly in mesh.polygons:
        if not include_all_faces and not attr.data[poly.index].value:
            continue

        indices = list(poly.vertices)
        if len(indices) < 3:
            continue

        # Fan triangulation per flagged face
        for i in range(1, len(indices) - 1):
            tri_indices = (indices[0], indices[i], indices[i + 1])
            verts = []
            for vert_index in tri_indices:
                co = mesh.vertices[vert_index].co
                transformed = transform_vector(transformation_matrix, co)
                verts.append([round5(transformed[0]), round5(transformed[1]), round5(transformed[2])])
            collider_polys.append(verts)

    mesh_obj.to_mesh_clear()
    return collider_polys


def is_rigid_body_object(obj):
    # Prefer explicit geometry attribute (boolean) if present
    data_attrs = getattr(obj.data, 'attributes', None)
    if data_attrs:
        attr = data_attrs.get('is_rigid_body')
        if attr and hasattr(attr, 'data'):
            try:
                if any(bool(item.value) for item in attr.data):
                    return True
            except Exception:
                pass

    # Custom property opt-in
    if bool(obj.get('is_rigid_body', False)):
        return True

    # Blender rigid body settings
    rb = getattr(obj, 'rigid_body', None)
    return rb is not None


def determine_rigid_shape(obj):
    # Custom property override
    if 'rigid_body_shape' in obj:
        return str(obj['rigid_body_shape']).lower()
    if 'rigid_shape' in obj:
        return str(obj['rigid_shape']).lower()

    rb = getattr(obj, 'rigid_body', None)
    if rb and getattr(rb, 'collision_shape', None):
        return str(rb.collision_shape).lower()

    return 'box'


def collision_filter(obj):
    body = getattr(obj, 'rigid_body', None)
    if not body:
        return {}
    groups = sum(1 << index for index, enabled in enumerate(body.collision_collections) if enabled)
    # The default group needs no extra fields. Custom groups require a shared bit in both directions.
    return {} if groups == 1 else {'collisionGroup': groups, 'collisionMask': groups}


def build_body_from_object(obj, depsgraph, apply_modifiers, transform):
    if not is_rigid_body_object(obj):
        return None

    mesh_obj = obj.evaluated_get(depsgraph) if apply_modifiers else obj
    mesh = mesh_obj.to_mesh()

    if not mesh.vertices:
        mesh_obj.to_mesh_clear()
        return None

    min_coords = [float('inf')] * 3
    max_coords = [float('-inf')] * 3

    for vertex in mesh.vertices:
        position = transform_vector(transformation_matrix, vertex.co)
        for i in range(3):
            min_coords[i] = min(min_coords[i], position[i])
            max_coords[i] = max(max_coords[i], position[i])

    mesh_obj.to_mesh_clear()

    scale = transform['scale']
    center = [round5(((max_coords[i] + min_coords[i]) * 0.5) * scale[i]) for i in range(3)]
    extents = [round5(((max_coords[i] - min_coords[i]) * 0.5) * abs(scale[i])) for i in range(3)]

    shape = determine_rigid_shape(obj)
    volume = {'type': 'cuboid'}

    if shape in ('box', 'cuboid'):
        volume = {'type': 'cuboid', 'extents': extents}
    elif shape == 'sphere':
        radius = max(extents)
        volume = {'type': 'sphere', 'radius': radius}
    elif shape == 'cylinder':
        # Cylinder meshes in Blender point along +Z; after axis conversion the height lands on engine Y.
        radius = max(extents[0], extents[2])
        height = extents[1] * 2
        volume = {'type': 'cylinder', 'radius': radius, 'height': round5(height)}
    elif shape in ('ellipsoid', 'capsule', 'cone'):
        # Capsule/cone not directly supported: export as ellipsoid using extents
        volume = {'type': 'ellipsoid', 'radius': extents}
    elif shape in ('convex_hull', 'mesh'):
        # Fallback to tight-fitting cuboid
        volume = {'type': 'cuboid', 'extents': extents}

    if any(abs(c) > 1e-5 for c in center):
        volume['origin'] = center

    mass = 1.0
    rb = getattr(obj, 'rigid_body', None)
    if rb:
        mass = rb.mass if getattr(rb, 'type', 'ACTIVE') == 'ACTIVE' else 0.0
    elif obj.get('rigid_body_mass') is not None:
        mass = float(obj.get('rigid_body_mass'))

    body_component = {
        'type': 'body',
        'motionType': 'dynamic' if mass > 0 else 'static',
        'mass': round5(mass),
        'volume': volume,
        'isContinuousCollisionEnabled': bool(obj.get('luz_continuous_collision', False)),
    }
    if rb:
        volume.update(collision_filter(obj))
        body_component['friction'] = round5(float(rb.friction))
        body_component['restitution'] = round5(float(rb.restitution))
        if rb.kinematic:
            body_component['motionType'] = 'kinematic'

    return body_component


def should_export_passive_body_as_colliders(obj, body_component):
    """Use static mesh triangles where a passive Body would lose collision detail."""
    rigid_body = getattr(obj, 'rigid_body', None)
    if not rigid_body or getattr(rigid_body, 'type', 'ACTIVE') != 'PASSIVE':
        return False

    if determine_rigid_shape(obj) == 'mesh':
        return True

    volume = body_component.get('volume', {}) if body_component else {}
    if volume.get('type') != 'cuboid':
        return False

    extents = volume.get('extents', [])
    return len(extents) == 3 and any(abs(float(extent)) <= 1e-5 for extent in extents)


def light_component_from_object(obj):
    light = obj.data
    light_types = {'SPOT': 'spot', 'SUN': 'directional', 'POINT': 'point'}
    if light.type not in light_types:
        raise RuntimeError(f"Light '{obj.name}' uses unsupported type '{light.type}'; use Spot, Sun or Point")

    def light_property(name, default):
        return obj.get(name, light.get(name, default))

    def numeric_light_property(name, default):
        try:
            value = float(light_property(name, default))
        except (TypeError, ValueError):
            raise RuntimeError(f"Light '{obj.name}' property '{name}' must be numeric")
        if not math.isfinite(value):
            raise RuntimeError(f"Light '{obj.name}' property '{name}' must be finite")
        return value

    color = [round5(c) for c in light.color]
    intensity = round5(getattr(light, 'energy', 1.0) * numeric_light_property('luz_power_scale', 1.0))

    light_range = round5(numeric_light_property('luz_range', getattr(light, 'cutoff_distance', 40.0)))
    if light_range <= 0.0:
        raise RuntimeError(f"Light '{obj.name}' range must be greater than zero")

    softness = round5(numeric_light_property('luz_shadow_softness', getattr(light, 'spot_blend', 1.0)))

    clip_start = round5(numeric_light_property('luz_clip_start', 0.1))
    clip_end = round5(numeric_light_property('luz_clip_end', light_range))
    if clip_start <= 0.0:
        raise RuntimeError(f"Light '{obj.name}' property 'luz_clip_start' must be greater than zero")
    if clip_end <= clip_start:
        raise RuntimeError(f"Light '{obj.name}' property 'luz_clip_end' must be greater than luz_clip_start")

    shadow_size = [round5(numeric_light_property(name, 20.0)) for name in ('luz_shadow_width', 'luz_shadow_height')]
    if any(value <= 0.0 for value in shadow_size):
        raise RuntimeError(f"Light '{obj.name}' shadow width and height must be greater than zero")

    component = {
        'type': 'light',
        'lightType': light_types[light.type],
        'shadowSize': shadow_size,
        'color': color,
        'intensity': intensity,
        'range': light_range,
        'softness': softness,
        'clipPlanes': [clip_start, clip_end],
        'volumetricIntensity': max(0.0, float(light_property('luz_volumetric_intensity', 0.0))),
        'volumetricDensity': max(0.0, float(light_property('luz_volumetric_density', 0.02))),
        'volumetricAnisotropy': max(-0.9, min(0.9, float(light_property('luz_volumetric_anisotropy', 0.35)))),
        'volumetricNoiseScale': max(0.0, float(light_property('luz_volumetric_noise_scale', 1.5))),
        'volumetricNoiseSpeed': max(0.0, float(light_property('luz_volumetric_noise_speed', 0.002))),
        'volumetricNoiseStrength': max(0.0, min(1.0, float(light_property('luz_volumetric_noise_strength', 0.6)))),
    }
    if light.type == 'SPOT':
        cone_angle = round5(math.degrees(getattr(light, 'spot_size', math.radians(90.0))))
        if not 0.0 < cone_angle < 180.0:
            raise RuntimeError(f"Light '{obj.name}' cone angle must be between 0 and 180 degrees, exclusively")
        component['coneAngle'] = cone_angle
        component['coneFalloff'] = round5(max(0.0, min(cone_angle, numeric_light_property('luz_cone_falloff', 10.0))))
    return component


def camera_navigation(obj, scale_divisor):
    settings = getattr(obj, 'luz_navigation', None)
    if not settings or settings.mode == 'free':
        return None
    if obj.data.type not in ('PERSP', 'ORTHO'):
        raise RuntimeError(f"Camera '{obj.name}' requires a perspective or orthographic lens for orbit navigation")
    if obj.data.type == 'ORTHO':
        minimum = settings.minimum_orthographic_scale
        maximum = settings.maximum_orthographic_scale
        zoom = {
            'minimumOrthographicScale': minimum / scale_divisor,
            'maximumOrthographicScale': maximum / scale_divisor,
        }
    else:
        minimum = settings.minimum_distance
        maximum = settings.maximum_distance
        zoom = {'minimumDistance': minimum, 'maximumDistance': maximum}
    if settings.minimum_pitch > settings.maximum_pitch or minimum > maximum:
        raise RuntimeError(f"Camera '{obj.name}' orbit minimums cannot exceed their maximums")
    return {
        'mode': 'orbit',
        'pivot': list(transform_vector(transformation_matrix, settings.pivot)),
        'minimumPitch': round5(math.degrees(settings.minimum_pitch)),
        'maximumPitch': round5(math.degrees(settings.maximum_pitch)),
        **zoom,
        'panLimit': settings.pan_limit / 100,
        'verticalPanLimit': settings.vertical_pan_limit / 100,
    }


def camera_component_from_object(obj, scene):
    camera = obj.data

    render = scene.render
    aspect = 1.0
    if render.resolution_y != 0:
        aspect = (render.resolution_x * render.pixel_aspect_x) / (render.resolution_y * render.pixel_aspect_y)

    # Radians.
    vertical_angle = getattr(camera, 'angle_y', None)
    if vertical_angle is None or vertical_angle == 0:
        vertical_angle = getattr(camera, 'angle', math.radians(90.0))

    # Degrees.
    field_of_view = math.degrees(vertical_angle)

    clip_start = float(getattr(camera, 'clip_start', 0.1))
    clip_end = float(getattr(camera, 'clip_end', 100.0))

    dof = getattr(camera, 'dof', None)
    depth_of_field_enabled = bool(getattr(dof, 'use_dof', False)) if dof else False
    focus_distance = float(getattr(dof, 'focus_distance', 10.0)) if dof else 10.0
    focus_object = getattr(dof, 'focus_object', None) if dof else None
    if focus_object is not None:
        camera_position = obj.matrix_world.translation
        focus_position = focus_object.matrix_world.translation
        camera_forward = obj.matrix_world.to_quaternion() @ mathutils.Vector((0.0, 0.0, -1.0))
        focus_distance = abs((focus_position - camera_position).dot(camera_forward.normalized()))

    focal_length = float(getattr(camera, 'lens', 50.0))
    f_stop = float(getattr(dof, 'aperture_fstop', 2.8)) if dof else 2.8
    sensor_height = 2.0 * focal_length * math.tan(vertical_angle * 0.5)

    optical_values = {
        'focusDistance': focus_distance,
        'focalLength': focal_length,
        'sensorHeight': sensor_height,
        'fStop': f_stop,
    }
    for name, value in optical_values.items():
        if not math.isfinite(value) or value <= 0.0:
            raise RuntimeError(f"Camera '{obj.name}' has invalid depth-of-field value '{name}': {value}")

    horizontal = camera.sensor_fit == 'HORIZONTAL' or (camera.sensor_fit == 'AUTO' and aspect >= 1)
    # The lens and both orbit bounds share the same vertical world units in luz.
    scale_divisor = aspect if horizontal else 1
    height = camera.ortho_scale / scale_divisor if camera.type == 'ORTHO' else 0
    navigation = camera_navigation(obj, scale_divisor)
    return {
        'type': 'camera',
        **({'navigation': navigation} if navigation else {}),
        **({'orthographicHeight': height} if height else {}),
        'aspect': float(aspect),
        'fieldOfView': float(field_of_view),
        'clipPlanes': [clip_start, clip_end],
        'isDepthOfFieldEnabled': depth_of_field_enabled,
        **optical_values,
    }


def derive_reflection_plane_from_object(obj, depsgraph, apply_modifiers):
    mesh_obj = obj.evaluated_get(depsgraph) if apply_modifiers else obj
    mesh = mesh_obj.to_mesh()

    try:
        polygons = [polygon for polygon in mesh.polygons if polygon.area > 1e-12]
        if not polygons:
            return None

        reference_normal = max(polygons, key=lambda polygon: polygon.area).normal.normalized()
        normal = mathutils.Vector((0.0, 0.0, 0.0))
        point = mathutils.Vector((0.0, 0.0, 0.0))
        total_area = 0.0

        for polygon in polygons:
            area = float(polygon.area)
            polygon_normal = polygon.normal.normalized()
            if polygon_normal.dot(reference_normal) < 0.0:
                polygon_normal.negate()

            normal += polygon_normal * area
            point += polygon.center * area
            total_area += area

        if normal.length_squared <= 1e-12 or total_area <= 1e-12:
            return None

        normal.normalize()
        point /= total_area

        # Keep the conventional Blender local +Z side as the reflector front
        # whenever the fitted direction has an unambiguous orientation.
        if normal.z < 0.0:
            normal.negate()

        engine_normal = mathutils.Vector(transform_vector(transformation_matrix, normal))
        engine_point = mathutils.Vector(transform_vector(transformation_matrix, point))
        engine_normal.normalize()

        return {
            'normal': [float(value) for value in engine_normal],
            'offset': float(engine_normal.dot(engine_point)),
        }
    finally:
        mesh_obj.to_mesh_clear()


def reflector_component_from_object(obj, depsgraph, apply_modifiers):
    if not bool(obj.get('luz_planar_reflector', False)):
        return None

    component = {
        'type': 'reflector',
        'resolutionScale': max(0.1, min(1.0, float(obj.get('luz_reflection_resolution', 0.5)))),
        'clipBias': max(0.0, float(obj.get('luz_reflection_clip_bias', 0.001))),
        'intensity': max(0.0, float(obj.get('luz_reflection_intensity', 1.0))),
        'maximumRoughness': max(0.04, min(1.0, float(obj.get('luz_reflection_maximum_roughness', 0.8)))),
    }

    plane = derive_reflection_plane_from_object(obj, depsgraph, apply_modifiers)
    if plane:
        component.update(plane)

    if 'luz_reflection_offset' in obj:
        component['offset'] = float(obj['luz_reflection_offset'])

    mesh_names = obj.get('luz_reflection_meshes')
    if isinstance(mesh_names, str):
        component['meshes'] = [name.strip() for name in mesh_names.split(',') if name.strip()]

    return component


def select_mesh_objects(objects, only_visible=False):
    return sorted(
        (obj for obj in objects if obj.type == 'MESH' and (not only_visible or obj.visible_get())), key=source_identity
    )


def source_identity(source):
    library = bpy.path.abspath(source.library.filepath) if source.library else ''
    return library + '::' + source.name_full


def asset_filename(source):
    name = ''.join(c if c.isalnum() or c in '._-' else '_' for c in source.name).strip('.') or 'asset'
    # Hash even local names: case-insensitive filesystems and sanitized names can collide.
    suffix = hashlib.sha256(source_identity(source).encode('utf-8')).hexdigest()[:12]
    return f'{name}-{suffix}'


def is_content_addressed_model_file(filename):
    for suffix in ('.model.json', '.geometry'):
        if not filename.endswith(suffix):
            continue
        stem = filename[: -len(suffix)]
        separator = stem.rfind('-')
        digest = stem[separator + 1 :]
        return (
            separator > 0 and len(digest) == 12 and all(character in '0123456789abcdef' for character in digest.lower())
        )
    return False


def document_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for child in value.values():
            yield from document_strings(child)
    elif isinstance(value, list):
        for child in value:
            yield from document_strings(child)


def document_models(value):
    if isinstance(value, dict):
        if value.get('type') == 'model':
            yield value
        for child in value.values():
            yield from document_models(child)
    elif isinstance(value, list):
        for child in value:
            yield from document_models(child)


def validate_animation_document(document, path):
    def reject():
        raise ValueError(f"Invalid animation document '{path}'")

    def is_number(value):
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)

    if (
        not isinstance(document, dict)
        or document.get('type') != 'skeletalAnimation'
        or type(document.get('schemaVersion')) is not int
        or document['schemaVersion'] != 1
        or not isinstance(document.get('keyframes'), dict)
        or not document['keyframes']
        or not is_number(document.get('duration'))
        or document['duration'] <= 0
        or ('isAutoplayEnabled' in document and not isinstance(document['isAutoplayEnabled'], bool))
        or ('playback' in document and document['playback'] not in ('once', 'loop'))
    ):
        reject()
    for tracks in document['keyframes'].values():
        if not isinstance(tracks, dict):
            reject()
        for channel, size in (('translation', 3), ('rotation', 4), ('scale', 3)):
            keys = tracks.get(channel)
            if not isinstance(keys, list) or not keys:
                reject()
            previous_time = -1
            for key in keys:
                if not isinstance(key, dict):
                    reject()
                time, value = key.get('time'), key.get('value')
                if (
                    not is_number(time)
                    or time < 0
                    or time <= previous_time
                    or time > document['duration']
                    or not isinstance(value, list)
                    or len(value) != size
                    or not all(is_number(component) for component in value)
                ):
                    reject()
                if (
                    channel == 'rotation'
                    and abs(math.sqrt(sum(component * component for component in value)) - 1) > 1e-4
                ):
                    reject()
                if channel == 'scale' and any(abs(component) < 1e-8 for component in value):
                    reject()
                previous_time = time


def cleanup_obsolete_model_exports(asset_root):
    """Remove generated assets only after their complete reference graph is readable."""
    models_dir = os.path.abspath(os.path.join(asset_root, 'models'))
    animations_dir = os.path.abspath(os.path.join(asset_root, 'animations'))
    document_paths = []
    for directory_name, suffix in (('scenes', '.scene.json'), ('entities', '.entity.json')):
        directory = os.path.join(asset_root, directory_name)
        if not os.path.isdir(directory):
            continue
        for root, _, filenames in os.walk(directory):
            document_paths.extend(os.path.join(root, filename) for filename in filenames if filename.endswith(suffix))
    if os.path.isdir(models_dir):
        for root, _, filenames in os.walk(models_dir):
            document_paths.extend(
                os.path.join(root, filename)
                for filename in filenames
                if filename.endswith('.model.json') and not is_content_addressed_model_file(filename)
            )
    if not document_paths:
        return []

    referenced = set()
    visited = set()
    model_documents = []
    try:
        while document_paths:
            document_path = os.path.abspath(document_paths.pop())
            identity = os.path.normcase(document_path)
            if identity in visited:
                continue
            visited.add(identity)
            with open(document_path, encoding='utf-8') as document_file:
                document = json.load(document_file)
            if not isinstance(document, dict):
                raise ValueError(f"Invalid asset document '{document_path}'")
            if document_path.lower().endswith('.model.json'):
                referenced.add(identity)
                referenced.add(os.path.normcase(document_path[: -len('.model.json')] + '.geometry'))
                model_documents.append((document_path, document))
            else:
                model_documents.extend((document_path, model) for model in document_models(document))
            for value in document_strings(document):
                if value.lower().endswith(('.model.json', '.entity.json')):
                    document_paths.append(os.path.join(os.path.dirname(document_path), value))
        for model_path, model in model_documents:
            animations = model.get('animations', {})
            if not isinstance(animations, dict):
                raise ValueError(f"Invalid animation references in '{model_path}'")
            for name, value in animations.items():
                if not isinstance(value, str) or not value.strip():
                    raise ValueError(f"Invalid animation reference '{name}' in '{model_path}'")
                animation_path = os.path.abspath(os.path.join(os.path.dirname(model_path), value))
                with open(animation_path, encoding='utf-8') as animation_file:
                    animation = json.load(animation_file)
                validate_animation_document(animation, animation_path)
                referenced.add(os.path.normcase(animation_path))
    except (OSError, ValueError, TypeError) as error:
        print(f'[luz Export] Skipping stale model cleanup because an asset document is invalid: {error}')
        return []

    removed = []
    for directory in (models_dir, animations_dir):
        if not os.path.isdir(directory):
            continue
        if os.path.normcase(os.path.realpath(directory)) != os.path.normcase(os.path.abspath(directory)):
            continue
        for filename in os.listdir(directory):
            if directory == models_dir:
                if not is_content_addressed_model_file(filename):
                    continue
            else:
                digest, suffix = filename[:64], filename[64:]
                if (
                    len(digest) != 64
                    or suffix != '.animation.json'
                    or any(character not in '0123456789abcdef' for character in digest)
                ):
                    continue
            path = os.path.join(directory, filename)
            if not os.path.isfile(path) or os.path.islink(path):
                continue
            if os.path.normcase(os.path.abspath(path)) in referenced:
                continue
            try:
                os.remove(path)
                removed.append(path)
            except FileNotFoundError:
                pass
    return removed


def document_reference(target, document):
    relative = os.path.relpath(target, os.path.dirname(document)).replace(os.sep, '/')
    return relative if relative.startswith('.') else './' + relative


class EntityHierarchyExporter:
    """Shared scene/selected-root writer. Source assets and placements have separate identities."""

    def __init__(
        self,
        context,
        filepath,
        only_visible,
        apply_modifiers,
        bake_animation=False,
        animation_tolerances=None,
        animation_source='timeline',
        in_place=False,
    ):
        self.context = context
        self.filepath = os.path.abspath(filepath)
        self.depsgraph = context.evaluated_depsgraph_get()
        self.only_visible = only_visible
        self.apply_modifiers = apply_modifiers
        self.base_path = get_base_path(filepath)
        directory = os.path.dirname(self.filepath)
        asset_root = (
            os.path.dirname(directory) if os.path.basename(directory).lower() in ('scenes', 'entities') else directory
        )
        self.sounds_dir = os.path.join(asset_root, 'sounds')
        self.models_dir = os.path.join(asset_root, 'models')
        self.entities_dir = os.path.join(asset_root, 'entities')
        self.textures = TextureCollector(self.base_path, asset_root)
        self.models = {}
        self.collections = {}
        self.collection_stack = []
        self.colliders = {}
        self.bake_animation = bake_animation
        self.animation_tolerances = animation_tolerances
        if animation_source not in ('timeline', 'actions'):
            raise RuntimeError('Animation source must be timeline or actions')
        self.animation_source = animation_source
        self.in_place = in_place
        self.animation_nodes = []
        self.animation_references = {}
        self.tracking_constraints = {}
        self.pending_documents = []
        self.pending_models = []
        self.skeletons = []

    def world(self, obj):
        return obj.evaluated_get(self.depsgraph).matrix_world.copy()

    def visible(self, obj, collection_source=False):
        if obj.get('luz_preview_only', False):
            return False
        if not self.only_visible:
            return True
        # Unlinked collection sources have no view-layer visibility of their own.
        return not obj.hide_render and (not obj.hide_viewport if collection_source else obj.visible_get())

    def model(self, obj, document):
        identity = source_identity(obj)
        if identity not in self.models:
            write_export_status(self.filepath, 'Exporting models from Blender', len(self.models))
            path = os.path.join(self.models_dir, asset_filename(obj) + '.model.json')
            os.makedirs(self.models_dir, exist_ok=True)
            skeleton = (
                SkeletalExport(obj, self.depsgraph)
                if self.bake_animation and any(modifier.type == 'ARMATURE' for modifier in obj.modifiers)
                else None
            )
            if skeleton:
                with skeleton.undeformed(self.context) as depsgraph:
                    data = build_model_from_object(
                        obj, depsgraph, self.apply_modifiers, self.base_path, skeleton, self.textures
                    )
                data['armatures'] = {skeleton.armature.name: skeleton.skeleton()}
                self.skeletons.append((skeleton, data))
                self.depsgraph = self.context.evaluated_depsgraph_get()
            else:
                data = build_model_from_object(
                    obj, self.depsgraph, self.apply_modifiers, self.base_path, textures=self.textures
                )
            self.pending_models.append((path, data))
            self.models[identity] = path
        return document_reference(self.models[identity], document)

    def keys(self, objects):
        result = {}
        for obj in sorted(objects, key=source_identity):
            name = obj.name
            if name in result:
                name = asset_filename(obj)
            while name in result:
                name += '_'
            result[name] = obj
        return result

    def forest(self, objects, document, standalone=False, collection_source=False, offset=None):
        scopes = {} if standalone or collection_source else scene_set_members(self.context.scene)
        members = set(objects)
        included = set()
        for obj in members:
            is_path = is_path_object(None, obj)
            if self.visible(obj, collection_source) and (is_path or obj.type in ('EMPTY', 'MESH', 'CAMERA', 'LIGHT')):
                included.add(obj)
                parent = obj.parent
                while parent in members:
                    included.add(parent)
                    parent = parent.parent
        roots = [obj for obj in included if obj.parent not in included]

        paths = {}
        tracking_cameras = []
        mechanism_nodes = []

        def build(obj, path, parent_world=None):
            paths[obj] = path
            key = '/'.join(path)
            world = self.world(obj)
            if parent_world is not None:
                try:
                    local = parent_world.inverted() @ world
                except ValueError as error:
                    raise RuntimeError(f"'{key}' has a singular parent transform") from error
            else:
                local = offset @ world if offset is not None else world
            transform = convert_transform(local, key)
            if obj.parent_type == 'BONE':
                raise RuntimeError(f"'{key}' uses bone parenting, which entity export does not support")
            children = {
                name: build(child, (*path, name), world)
                for name, child in self.keys([child for child in included if child.parent == obj]).items()
            }
            components = {}
            visible = self.visible(obj, collection_source)
            if visible and obj.instance_type == 'COLLECTION' and obj.instance_collection:
                reference = {'entity': self.collection(obj.instance_collection, document)}
                # A wrapper is needed only if the instancer also parents ordinary objects.
                if children or self.bake_animation or getattr(obj, 'luz_sounds', ()):
                    collection_key = 'Collection'
                    while collection_key in children:
                        collection_key += '_'
                    children[collection_key] = reference
                else:
                    return dict(reference, **transform)
            elif visible and obj.type == 'MESH':
                components[obj.data.name] = self.model(obj, document)
                body = build_body_from_object(obj, self.depsgraph, self.apply_modifiers, transform)
                passive = should_export_passive_body_as_colliders(obj, body)
                polygons = build_colliders_from_object(
                    obj, self.depsgraph, self.apply_modifiers, include_all_faces=passive
                )
                if body and (parent_world is not None or collection_source):
                    raise RuntimeError(
                        f"'{key}' has a nested physics body. Move the body to a scene/entity root; compound bodies are unsupported"
                    )
                if polygons and (
                    standalone or collection_source or parent_world is not None or children or (body and not passive)
                ):
                    raise RuntimeError(
                        f"'{key}' has attached polygon colliders. Use a root body or export a flat static surface in a whole scene"
                    )
                if passive:
                    if not polygons:
                        raise RuntimeError(f"Passive rigid body '{key}' has no faces to export as static colliders")
                    body = None
                if body:
                    self.add_generated_component(components, 'Body', body)
                reflector = reflector_component_from_object(obj, self.depsgraph, self.apply_modifiers)
                if reflector:
                    self.add_generated_component(components, 'Reflector', reflector)
                filters = collision_filter(obj) if polygons else {}
                for index, vertices in enumerate(polygons):
                    collider_name = f'{key}_collider_{index}'
                    self.colliders[collider_name] = {'type': 'polygon', 'vertices': vertices, **filters}
                    if obj in scopes:
                        self.collider_sets[collider_name] = scopes[obj]
            elif visible and obj.type == 'CAMERA':
                components[obj.data.name] = camera_component_from_object(obj, self.context.scene)
            elif visible and obj.type == 'LIGHT':
                components[obj.data.name] = light_component_from_object(obj)
            result = dict(transform, components=components)
            if visible:
                export_sounds(obj, components, self.sounds_dir, document)
                mechanism_nodes.append((obj, result))
            if visible and obj.type == 'CAMERA':
                constraint = camera_tracking_constraint(obj)
                if constraint:
                    tracking_cameras.append((obj, result, constraint))
                elif any(item.type == 'TRACK_TO' and not item.mute for item in obj.constraints):
                    print(f"[luz Export] Camera '{obj.name}' uses evaluated rotation for this Track To configuration")
            if children:
                result['children'] = children
            if self.bake_animation:
                self.animation_references[id(result)] = transform
                self.animation_nodes.append(
                    (
                        obj,
                        obj.parent if parent_world is not None else None,
                        offset if parent_world is None else None,
                        result,
                        key,
                    )
                )
            return result

        entities = {name: build(obj, (name,)) for name, obj in self.keys(roots).items()}
        scoped_paths = {
            key: {obj: path for obj, path in paths.items() if obj not in scopes or scopes[obj] == key}
            for key in {None, *scopes.values()}
        }
        for obj, node in mechanism_nodes:
            mechanisms = build_mechanisms(obj, scoped_paths[scopes.get(obj)], node)
            if any('walkAction' in item['settings'] for item in mechanisms.values()):
                if not self.bake_animation or self.animation_source != 'actions':
                    raise RuntimeError(f"Walker '{obj.name}' requires Export animation with Action clips")
            for name, mechanism in mechanisms.items():
                settings = mechanism['settings']
                if settings['subtype'] == 'animation':
                    if not self.bake_animation:
                        raise RuntimeError(f"Animation sensor '{obj.name}/{name}' requires Export animation")
                elif standalone or collection_source:
                    if settings['subtype'] != 'audio' or obj.luz_mechanisms[name].source.source != obj:
                        raise RuntimeError(
                            'Mechanics require a whole-scene export except local animation sensors and audio'
                        )
                    settings['source']['entityPath'] = '.'
                node['components'][name] = mechanism
        for obj, node, constraint in tracking_cameras:
            if constraint.target in paths and constraint.target not in scoped_paths[scopes.get(obj)]:
                raise RuntimeError('Camera tracking cannot cross set boundaries')
            target_path = paths.get(constraint.target)
            if target_path is None:
                print(
                    f"[luz Export] Camera '{obj.name}' uses evaluated rotation because its Track To target "
                    f"'{constraint.target.name}' is outside the exported hierarchy"
                )
                continue
            camera_path = paths[obj]
            shared = 0
            while shared < min(len(camera_path), len(target_path)) and camera_path[shared] == target_path[shared]:
                shared += 1
            tokens = [str(len(camera_path) - shared)]
            tokens.extend(name.replace('~', '~0').replace('/', '~1') for name in target_path[shared:])
            node['components'][obj.data.name]['trackTargetPath'] = '/'.join(tokens)
            self.tracking_constraints[id(node)] = constraint
        if not standalone and not collection_source:
            self.scene_paths = paths
            self.scopes = scopes
            self.signals = build_scene_signals(self.context.scene, paths, scopes)
        return entities

    @staticmethod
    def add_generated_component(components, name, component):
        key = name
        index = 1
        while key in components:
            key = f'{name}.{index:03d}'
            index += 1
        components[key] = component

    def collection(self, collection, document):
        identity = source_identity(collection)
        if identity in self.collection_stack:
            raise RuntimeError('Recursive collection instance: ' + ' -> '.join(self.collection_stack + [identity]))
        if identity not in self.collections:
            self.collection_stack.append(identity)
            try:
                path = os.path.join(self.entities_dir, asset_filename(collection) + '.entity.json')
                offset = mathutils.Matrix.Translation(-collection.instance_offset)
                children = self.forest(
                    collection.all_objects, path, standalone=True, collection_source=True, offset=offset
                )
                self.pending_documents.append((path, {'children': children}))
                self.collections[identity] = path
            finally:
                self.collection_stack.pop()
        return document_reference(self.collections[identity], document)

    def finish(self, objects):
        if self.bake_animation:
            if self.animation_source == 'timeline':
                self.bake(objects)
            else:
                self.validate_instances(objects)
                scene = self.context.scene
                self.bake_actions(scene.render.fps / scene.render.fps_base)
                self.bake_object_actions(scene.render.fps / scene.render.fps_base)
            skeletal_clips = {skeleton.obj: data.get('animations', {}) for skeleton, data in self.skeletons}
            for obj, _, _, node, _ in self.animation_nodes:
                clips = {
                    name: component
                    for name, component in node['components'].items()
                    if isinstance(component, dict) and component.get('type') == 'animation'
                }
                for sensor in getattr(obj, 'luz_mechanisms', ()):
                    if sensor.subtype != 'animation' or sensor.name not in node['components']:
                        continue
                    available = clips if sensor.animation_target == 'object' else skeletal_clips.get(obj, {})
                    if sensor.animation_name not in available:
                        raise RuntimeError(
                            f"Animation sensor '{obj.name}/{sensor.name}' references missing animation '{sensor.animation_name}'"
                        )
                if clips:
                    self.configure_playback(obj, clips, len(clips) == 1)
            for skeleton, data in self.skeletons:
                for settings in getattr(skeleton.obj, 'luz_mechanisms', ()):
                    if settings.subtype != 'walk':
                        continue
                    for field in WALK_ACTIONS:
                        action = getattr(settings, field)
                        if action and action.name not in data.get('animations', {}):
                            raise RuntimeError(f"Walker '{skeleton.obj.name}' has no exported action '{action.name}'")
                self.configure_playback(
                    skeleton.armature, data.get('animations', {}), self.animation_source == 'timeline'
                )
        else:
            self.validate_instances(objects)
        for path, data in self.pending_models:
            write_animation_files(path, data)
        for path, data in self.pending_models:
            write_geometry_file(path, data)
            write_model_file(path, data)
        for path, data in self.pending_documents:
            self.publish(path, data)

    def configure_playback(self, obj, clips, autoplay):
        initial = obj.get('luz_initial_animation', '')
        if initial and initial not in clips:
            raise RuntimeError(f"Startup action '{initial}' is not exported for '{obj.name}'")
        for name, clip in clips.items():
            action = bpy.data.actions.get(name) if self.animation_source == 'actions' else None
            clip['isAutoplayEnabled'] = name == initial if initial else autoplay
            if 'playback' in clip or 'luz_loop_animation' in obj or (action and 'luz_loop_animation' in action):
                clip['playback'] = (
                    'loop'
                    if (
                        action.get('luz_loop_animation', obj.get('luz_loop_animation', False))
                        if action
                        else obj.get('luz_loop_animation', False)
                    )
                    else 'once'
                )

    def bake(self, objects):
        scene = self.context.scene
        sample_rate = scene.render.fps / scene.render.fps_base
        if scene.frame_end <= scene.frame_start or not math.isfinite(sample_rate) or sample_rate <= 0:
            raise RuntimeError('Animation baking needs at least two frames and a positive frame rate')
        tracks = [[] for _ in self.animation_nodes]
        track_spaces = [
            self.world(parent)
            if parent is not None
            else offset.inverted()
            if offset is not None
            else mathutils.Matrix.Identity(4)
            for _, parent, offset, _, _ in self.animation_nodes
        ]
        rig_ancestors = set()
        for skeleton, _ in self.skeletons:
            ancestor = skeleton.armature
            while ancestor is not None:
                rig_ancestors.add(ancestor)
                ancestor = ancestor.parent
        for frame in range(scene.frame_start, scene.frame_end + 1):
            scene.frame_set(frame)
            self.depsgraph = self.context.evaluated_depsgraph_get()
            write_export_status(
                self.filepath,
                'Baking animation',
                frame - scene.frame_start,
                scene.frame_end - scene.frame_start,
            )
            for track, (obj, parent, offset, node, key) in zip(tracks, self.animation_nodes):
                world = self.world(obj)
                if parent is not None:
                    try:
                        local = self.world(parent).inverted() @ world
                    except ValueError as error:
                        raise RuntimeError(f"'{key}' has a singular parent at frame {frame}") from error
                else:
                    local = offset @ world if offset is not None else world
                track.append(convert_transform(local, f'{key}, frame {frame}'))
            self.validate_instances(objects)
            for skeleton, _ in self.skeletons:
                skeleton.sample(self.depsgraph, frame)
        for skeleton, data in self.skeletons:
            data['animations'] = {'Timeline': skeleton.clip(sample_rate, self.animation_tolerances, self.in_place)}
        for track, space, (obj, parent, offset, node, key) in zip(tracks, track_spaces, self.animation_nodes):
            if self.in_place and (parent is None or obj in rig_ancestors):
                track = make_animation_in_place(track, space)
            self.add_object_animation(track, node, key, 'Timeline', sample_rate)

    def add_object_animation(self, track, node, key, name, sample_rate, retain_constant=False):
        first = self.animation_references[id(node)]
        initial_rotation = mathutils.Quaternion((first['rotation'][3], *first['rotation'][:3]))
        inverse_rotation = initial_rotation.conjugated()
        initial_translation = mathutils.Vector(first['translation'])
        samples = []
        previous_rotation = None
        for index, pose in enumerate(track):
            translation = inverse_rotation @ (mathutils.Vector(pose['translation']) - initial_translation)
            rotation = inverse_rotation @ mathutils.Quaternion((pose['rotation'][3], *pose['rotation'][:3]))
            rotation.normalize()
            if previous_rotation is not None and rotation.dot(previous_rotation) < 0:
                rotation.negate()
            previous_rotation = rotation.copy()
            scale = [pose['scale'][axis] / first['scale'][axis] for axis in range(3)]
            if min(scale) < 1e-8:
                raise RuntimeError(f"'{key}' changes scale sign at frame {index}; animated scales must not cross zero")
            samples.append(
                {
                    'translation': list(translation),
                    'rotation': [rotation.x, rotation.y, rotation.z, rotation.w],
                    'scale': scale,
                }
            )

        def identity(sample):
            return (
                max(abs(v) for v in sample['translation']) <= 1e-6
                and max(abs(v - 1) for v in sample['scale']) <= 1e-6
                and max(abs(v) for v in sample['rotation'][:3]) <= 1e-6
            )

        if not retain_constant and all(identity(sample) for sample in samples):
            return
        if any(name.startswith(key + '_collider_') for name in self.colliders):
            raise RuntimeError(f"'{key}' has moving polygon colliders; use a supported root body shape")
        for component in node['components'].values():
            if isinstance(component, dict) and component.get('type') == 'body':
                if any(max(abs(v - 1) for v in sample['scale']) > 1e-6 for sample in samples):
                    raise RuntimeError(
                        f"'{key}' animates body scale; collider dimensions are baked and must remain constant"
                    )
                component['motionType'] = 'kinematic'
        animation = build_animation_tracks(samples, sample_rate, self.animation_tolerances)
        if not animation['tracks']:
            animation['tracks']['translation'] = [
                {'time': 0, 'value': samples[0]['translation']},
                {'time': animation['duration'], 'value': samples[-1]['translation']},
            ]
        self.add_generated_component(
            node['components'],
            name,
            {'type': 'animation', 'schemaVersion': 2, 'playback': 'once', 'isAutoplayEnabled': False, **animation},
        )

    def bake_actions(self, sample_rate):
        if not math.isfinite(sample_rate) or sample_rate <= 0:
            raise RuntimeError('Animation baking needs a positive frame rate')
        rigs = {}
        for skeleton, data in self.skeletons:
            data['animations'] = {}
            rigs.setdefault(skeleton.armature, []).append((skeleton, data))
        for armature, models in rigs.items():
            animation = armature.animation_data
            if animation is None:
                continue
            if animation.use_tweak_mode:
                raise RuntimeError(f"'{armature.name}': exit NLA tweak mode before exporting action clips")
            references = []
            if animation.action:
                references.append((animation.action, animation.action_slot))
            for track in animation.nla_tracks:
                for strip in track.strips:
                    if strip.type == 'CLIP' and strip.action:
                        references.append((strip.action, strip.action_slot))
                    elif strip.type == 'META':
                        raise RuntimeError(f"'{armature.name}': unpack NLA meta strips before exporting action clips")
            references = sorted(set(references), key=lambda item: (item[0].name, item[1].identifier if item[1] else ''))
            names = set()
            for action, slot in references:
                curves = []
                for layer in action.layers:
                    for strip in layer.strips:
                        bag = strip.channelbag(slot) if slot else None
                        if bag:
                            curves.extend(bag.fcurves)
                if not curves:
                    continue
                if all(
                    curve.data_path
                    in {'location', 'rotation_euler', 'rotation_quaternion', 'rotation_axis_angle', 'scale'}
                    for curve in curves
                ):
                    continue
                for curve in curves:
                    if not curve.data_path.startswith('pose.bones[') or curve.data_path.rsplit('.', 1)[-1] not in (
                        'location',
                        'rotation_euler',
                        'rotation_quaternion',
                        'rotation_axis_angle',
                        'scale',
                    ):
                        raise RuntimeError(
                            f"'{armature.name}', action '{action.name}': separate clips require bone transform channels; "
                            'keep object motion and custom-property animation in Timeline'
                        )
                    try:
                        armature.path_resolve(curve.data_path)
                    except (ValueError, KeyError) as error:
                        raise RuntimeError(
                            f"'{armature.name}', action '{action.name}': incompatible bone channel"
                        ) from error
                name = action.name
                suffix = 1
                while name in names:
                    name = f'{action.name}.{suffix:03d}'
                    suffix += 1
                names.add(name)
                frame_start = math.floor(action.frame_range[0])
                frame_end = max(frame_start + 1, math.ceil(action.frame_range[1]))
                with isolated_armature_action(self.context, armature, action, slot):
                    for skeleton, _ in models:
                        skeleton.samples = {bone.name: [] for bone in skeleton.bones}
                    for frame in range(frame_start, frame_end + 1):
                        self.context.scene.frame_set(frame)
                        depsgraph = self.context.evaluated_depsgraph_get()
                        write_export_status(
                            self.filepath, f'Baking action {name}', frame - frame_start, frame_end - frame_start
                        )
                        for skeleton, _ in models:
                            skeleton.sample(depsgraph, frame)
                    for skeleton, data in models:
                        clip = skeleton.clip(sample_rate, self.animation_tolerances, self.in_place)
                        clip['isAutoplayEnabled'] = False
                        data['animations'][name] = clip

    def bake_object_actions(self, sample_rate):
        for obj, parent, offset, node, key in self.animation_nodes:
            animation = obj.animation_data
            if animation is None:
                continue
            if animation.use_tweak_mode:
                raise RuntimeError(f"'{key}': exit NLA tweak mode before exporting actions")
            references = []
            if animation.action:
                references.append((animation.action, animation.action_slot))
            for nla_track in animation.nla_tracks:
                for strip in nla_track.strips:
                    if strip.type == 'CLIP' and strip.action:
                        references.append((strip.action, strip.action_slot))
                    elif strip.type == 'META':
                        raise RuntimeError(f"'{key}': unpack NLA meta strips before exporting actions")
            for action, slot in sorted(
                set(references), key=lambda item: (item[0].name, item[1].identifier if item[1] else '')
            ):
                curves = [
                    curve
                    for layer in action.layers
                    for strip in layer.strips
                    for curve in (strip.channelbag(slot).fcurves if slot and strip.channelbag(slot) else [])
                ]
                if not curves or (
                    obj.type == 'ARMATURE' and all(curve.data_path.startswith('pose.bones[') for curve in curves)
                ):
                    continue
                channels = {'location', 'rotation_euler', 'rotation_quaternion', 'rotation_axis_angle', 'scale'}
                if any(curve.data_path not in channels for curve in curves):
                    raise RuntimeError(
                        f"'{key}', action '{action.name}': object actions require transform channels only; use Timeline for mixed bone/object or custom-property animation"
                    )
                validate_object_action_dependencies(obj, action, key, self.tracking_constraints.get(id(node)))
                frame_start = math.floor(action.frame_range[0])
                frame_end = max(frame_start + 1, math.ceil(action.frame_range[1]))
                track = []
                with isolated_object_action(self.context, obj, action, slot):
                    space = (
                        self.world(parent)
                        if parent is not None
                        else offset.inverted()
                        if offset is not None
                        else mathutils.Matrix.Identity(4)
                    )
                    for frame in range(frame_start, frame_end + 1):
                        self.context.scene.frame_set(frame)
                        self.depsgraph = self.context.evaluated_depsgraph_get()
                        world = self.world(obj)
                        try:
                            local = (
                                self.world(parent).inverted() @ world
                                if parent is not None
                                else offset @ world
                                if offset is not None
                                else world
                            )
                        except ValueError as error:
                            raise RuntimeError(f"'{key}', action '{action.name}': singular parent transform") from error
                        track.append(convert_transform(local, f'{key}, action {action.name}, frame {frame}'))
                self.depsgraph = self.context.evaluated_depsgraph_get()
                if self.in_place and parent is None:
                    track = make_animation_in_place(track, space)
                self.add_object_animation(track, node, key, action.name, sample_rate, retain_constant=True)

    def validate_instances(self, objects):
        # Compare reconstructed placements against Blender's evaluated instance matrices.
        expected = []

        def collect(collection, placement, stack):
            identity = source_identity(collection)
            if identity in stack:
                raise RuntimeError('Recursive collection instance: ' + ' -> '.join(stack + [identity]))
            base = placement @ mathutils.Matrix.Translation(-collection.instance_offset)
            for obj in collection.all_objects:
                world = base @ self.world(obj)
                if obj.instance_type == 'COLLECTION' and obj.instance_collection:
                    collect(obj.instance_collection, world, stack + [identity])
                elif self.visible(obj, True):
                    expected.append((source_identity(obj), world))

        placements = set()
        for obj in objects:
            if obj.instance_type == 'COLLECTION' and obj.instance_collection and self.visible(obj):
                placements.add(obj)
                collect(obj.instance_collection, self.world(obj), [])
        for instance in self.depsgraph.object_instances:
            if not instance.is_instance or not instance.parent or instance.parent.original not in placements:
                continue
            identity = source_identity(instance.object.original)
            candidates = [matrix for source, matrix in expected if source == identity]
            if not candidates:  # A filtered source or the empty used to place a nested collection.
                continue

            def error(matrix):
                return max(
                    abs(matrix[row][col] - instance.matrix_world[row][col]) for row in range(4) for col in range(4)
                )

            magnitude = max(1.0, max(abs(v) for row in instance.matrix_world for v in row))
            if min(error(matrix) for matrix in candidates) > 1e-4 * magnitude:
                raise RuntimeError(
                    f"Collection placement for '{identity}' does not match Blender's evaluated pose; unsupported instance transform"
                )

    @staticmethod
    def publish(path, data):
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        write_text_atomic(path, json.dumps(data, indent=2, allow_nan=False) + '\n')


def _export_luz_scene(
    context,
    scene_filepath,
    only_visible=False,
    apply_modifiers=True,
    bake_animation=False,
    animation_tolerances=None,
    animation_source='timeline',
    in_place=False,
):
    scene_filepath = ensure_extension(scene_filepath, '.scene.json')
    writer = EntityHierarchyExporter(
        context,
        scene_filepath,
        only_visible,
        apply_modifiers,
        bake_animation,
        animation_tolerances,
        animation_source,
        in_place,
    )
    writer.collider_sets = {}
    entities = writer.forest(context.scene.objects, writer.filepath)
    if not entities:
        raise RuntimeError('No entities found to export (check visibility filter).')
    writer.finish(context.scene.objects)
    if bake_animation:
        context.scene.frame_set(context.scene.frame_start)
    scene_data = {
        '$schema': SCENE_SCHEMA_PATH,
        'entities': entities,
        'gravity': list(transform_vector(transformation_matrix, context.scene.gravity))
        if context.scene.use_gravity
        else [0, 0, 0],
    }
    scene_data['isRigidBodyInteractionEnabled'] = getattr(context.scene, 'luz_rigid_body_interaction_enabled', True)
    if writer.signals:
        scene_data['signals'] = writer.signals
    if writer.colliders:
        scene_data['colliders'] = writer.colliders
    if getattr(context.scene, 'luz_sets', None):
        export_sets(context.scene, writer, scene_data)
    write_export_status(writer.filepath, 'Exporting environment from Blender')
    environment = export_world_environment(context.scene.world, writer.filepath, writer.textures)
    if environment:
        scene_data['environment'] = environment
    atmosphere = export_atmosphere(context.scene.world, context.scene.camera)
    if atmosphere:
        scene_data['atmosphere'] = atmosphere
    write_export_status(writer.filepath, 'Finalizing Blender export')
    writer.publish(writer.filepath, scene_data)


def _export_luz_entity(
    context,
    entity_filepath,
    only_visible=False,
    apply_modifiers=True,
    bake_animation=False,
    animation_tolerances=None,
    animation_source='timeline',
    in_place=False,
):
    root = context.active_object
    if root is None:
        raise RuntimeError('Select an active object to export as the entity root')
    path = ensure_extension(entity_filepath, '.entity.json')
    writer = EntityHierarchyExporter(
        context,
        path,
        only_visible,
        apply_modifiers,
        bake_animation,
        animation_tolerances,
        animation_source,
        in_place,
    )
    objects = [root] + list(root.children_recursive)
    entities = writer.forest(objects, writer.filepath, standalone=True)
    if len(entities) != 1:
        raise RuntimeError('The selected root has no visible exportable descendants')
    entity = next(iter(entities.values()))
    entity['translation'] = [0.0, 0.0, 0.0]
    entity['rotation'] = [0.0, 0.0, 0.0, 1.0]
    writer.finish(objects)
    writer.publish(writer.filepath, entity)


@contextmanager
def animation_export_state(context, enabled):
    scene = context.scene
    frame, subframe = scene.frame_current, scene.frame_subframe
    world = scene.rigidbody_world
    physics_enabled = world.enabled if world else None
    try:
        if enabled:
            if world:
                world.enabled = False
            scene.frame_set(scene.frame_start)
        yield
    finally:
        if enabled:
            if world:
                world.enabled = physics_enabled
            scene.frame_set(frame, subframe=subframe)


def export_luz_entity(
    context,
    entity_filepath,
    only_visible=False,
    apply_modifiers=True,
    bake_animation=False,
    animation_tolerances=None,
    animation_source='timeline',
    in_place=False,
):
    path = ensure_extension(entity_filepath, '.entity.json')
    try:
        with stage_export(path) as prepared, animation_export_state(context, bake_animation):
            _export_luz_entity(
                context,
                prepared,
                only_visible,
                apply_modifiers,
                bake_animation,
                animation_tolerances,
                animation_source,
                in_place,
            )
        print(f'luz entity exported to: {path}')
    finally:
        remove_auxiliary_file(export_status_path(path))


def export_luz_scene(
    context,
    scene_filepath,
    only_visible=False,
    apply_modifiers=True,
    bake_animation=False,
    animation_tolerances=None,
    animation_source='timeline',
    in_place=False,
):
    scene_filepath = ensure_extension(scene_filepath, '.scene.json')
    write_export_status(scene_filepath, 'Preparing Blender export')
    try:
        with (
            stage_export(scene_filepath) as prepared,
            show_export_sets(context),
            animation_export_state(context, bake_animation),
        ):
            _export_luz_scene(
                context,
                prepared,
                only_visible,
                apply_modifiers,
                bake_animation,
                animation_tolerances,
                animation_source,
                in_place,
            )
        cleanup_obsolete_model_exports(str(get_asset_root(scene_filepath)))
        tolerances = animation_tolerances or DEFAULT_ANIMATION_TOLERANCES
        settings = {
            'filepath': bpy.path.relpath(os.path.abspath(scene_filepath))
            if bpy.data.filepath
            else os.path.abspath(scene_filepath),
            'only_visible': only_visible,
            'apply_modifiers': apply_modifiers,
            'bake_animation': bake_animation,
            'animation_source': animation_source,
            'in_place': in_place,
            **{f'animation_{channel}_tolerance': value for channel, value in tolerances.items()},
        }
        for name, value in settings.items():
            context.scene['luz_export_' + name] = value
        print(f'luz scene exported to: {scene_filepath}')
        if __package__:
            from . import studio

            studio.refresh_snapshot(scene_filepath)
    except Exception as error:
        if __package__:
            from . import studio

            studio.refresh_snapshot(scene_filepath, str(error))
        raise
    finally:
        remove_auxiliary_file(export_status_path(scene_filepath))


# ---------------------------------------------------------------------------
# Operator
# ---------------------------------------------------------------------------


EXPORT_OPTION_NAMES = (
    'filepath',
    'only_visible',
    'apply_modifiers',
    'bake_animation',
    'animation_source',
    'in_place',
    'animation_translation_tolerance',
    'animation_rotation_tolerance',
    'animation_scale_tolerance',
)


def get_property(key, default):
    def get(self):
        owner = self.id_data
        fallback = default(owner) if callable(default) else default
        return owner.get(key, fallback)

    return get


def set_property(key):
    def set(self, value):
        self.id_data[key] = value

    return set


def get_enum_property(key, choices):
    def get(self):
        value = self.id_data.get(key, choices[0])
        return choices.index(value) if value in choices else 0

    return get


def set_enum_property(key, choices):
    def set(self, value):
        self.id_data[key] = choices[value]

    return set


class LuzExportSettings(PropertyGroup):
    filepath: StringProperty(
        name='Destination',
        subtype='FILE_PATH',
        options={'PATH_SUPPORTS_BLEND_RELATIVE'},
        get=get_property('luz_export_filepath', ''),
        set=set_property('luz_export_filepath'),
    )
    only_visible: BoolProperty(
        name='Only visible objects',
        get=get_property('luz_export_only_visible', False),
        set=set_property('luz_export_only_visible'),
    )
    apply_modifiers: BoolProperty(
        name='Apply modifiers',
        get=get_property('luz_export_apply_modifiers', True),
        set=set_property('luz_export_apply_modifiers'),
    )
    bake_animation: BoolProperty(
        name='Export animation',
        get=get_property('luz_export_bake_animation', False),
        set=set_property('luz_export_bake_animation'),
    )
    animation_source: EnumProperty(
        name='Animation source',
        items=[
            ('timeline', 'Timeline', 'Bake the scene timeline'),
            ('actions', 'Action clips', 'Export assigned and NLA actions as separate clips'),
        ],
        get=get_enum_property('luz_export_animation_source', ('timeline', 'actions')),
        set=set_enum_property('luz_export_animation_source', ('timeline', 'actions')),
    )
    in_place: BoolProperty(
        name='Animate in place', get=get_property('luz_export_in_place', False), set=set_property('luz_export_in_place')
    )
    animation_translation_tolerance: FloatProperty(
        name='Translation tolerance',
        min=0,
        precision=6,
        get=get_property('luz_export_animation_translation_tolerance', 1e-5),
        set=set_property('luz_export_animation_translation_tolerance'),
    )
    animation_rotation_tolerance: FloatProperty(
        name='Rotation tolerance',
        min=0,
        precision=6,
        get=get_property('luz_export_animation_rotation_tolerance', 5e-5),
        set=set_property('luz_export_animation_rotation_tolerance'),
    )
    animation_scale_tolerance: FloatProperty(
        name='Scale tolerance',
        min=0,
        precision=6,
        get=get_property('luz_export_animation_scale_tolerance', 1e-5),
        set=set_property('luz_export_animation_scale_tolerance'),
    )


def resolve_mechanism_path(target, paths):
    if target not in paths:
        raise RuntimeError('Signal and behavior references must point to an exported object')
    return '/'.join(name.replace('~', '~0').replace('/', '~1') for name in paths[target])


def conveyor_points(owner, curve):
    if not curve or curve.type != 'CURVE' or len(curve.data.splines) != 1:
        raise RuntimeError(f"Conveyor '{owner.name}' needs a single open poly curve for each path")
    spline = curve.data.splines[0]
    if spline.type != 'POLY' or spline.use_cyclic_u or len(spline.points) < 2:
        raise RuntimeError(f"Conveyor '{owner.name}' needs open poly paths with two or more points")
    result = []
    for point in spline.points:
        position = curve.matrix_world @ point.co.xyz - owner.matrix_world.translation
        result.append([round5(position.x), round5(position.z), round5(-position.y)])
    return result


def is_path_object(_settings, obj):
    return obj.type == 'CURVE' and any(item.type == 'path' for item in getattr(obj, 'luz_mechanisms', ()))


def resolve_path_object(obj, paths):
    if not obj or not is_path_object(None, obj):
        raise RuntimeError('Choose an exported curve with a Path mechanic')
    return resolve_mechanism_path(obj, paths)


def build_reveal_surface(obj):
    if obj.type != 'MESH' or len(obj.data.polygons) != 1 or len(obj.data.polygons[0].vertices) != 4:
        raise RuntimeError('Reveal surface must have a single quad')
    corners = [obj.matrix_world @ obj.data.vertices[index].co for index in obj.data.polygons[0].vertices]
    edges = [b - a for a, b in zip(corners, corners[1:] + corners[:1])]
    normal = edges[0].cross(-edges[-1]).normalized()
    if abs(normal.dot(edges[1])) > 1e-5 or any(
        a.cross(b).dot(normal) < 1e-7 for a, b in zip(edges, edges[1:] + edges[:1])
    ):
        raise RuntimeError('Reveal surface must be a planar convex quad')
    return [[round5(p.x), round5(p.z), round5(-p.y)] for p in corners]


def build_path_points(obj):
    if obj.type != 'CURVE' or len(obj.data.splines) != 1:
        raise RuntimeError(f"Path '{obj.name}' needs one open poly spline")
    spline = obj.data.splines[0]
    if spline.type != 'POLY' or spline.use_cyclic_u or len(spline.points) < 2:
        raise RuntimeError(f"Path '{obj.name}' needs an open poly spline with at least two points")
    points = []
    for point in spline.points:
        position = obj.matrix_world @ point.co.xyz
        points.append([round5(position.x), round5(position.z), round5(-position.y)])
    if any(a == b for a, b in zip(points, points[1:])):
        raise RuntimeError(f"Path '{obj.name}' has a zero length segment")
    return points


def build_signal_reference(reference, paths):
    path = resolve_mechanism_path(reference.source, paths)
    matches = [item for item in reference.source.luz_mechanisms if item.name == reference.mechanic]
    if len(matches) != 1 or not signal_outputs(matches[0]):
        raise RuntimeError(f"Signal '{path}/{reference.mechanic}' must identify a mechanic with outputs")
    if reference.output not in {item[0] for item in signal_outputs(matches[0])}:
        raise RuntimeError(f"Signal '{path}/{reference.mechanic}' has no such output")
    return dict(entityPath=path, mechanic=reference.mechanic, output=reference.output)


def build_scene_signals(scene, paths, scopes=None, key=None):
    result = {}
    for reference in getattr(scene, 'luz_signals', ()):
        if scopes is not None and scopes.get(reference.source) != key:
            continue
        if not reference.name.strip() or reference.name in result:
            raise RuntimeError('Exported signal names must be nonempty and unique within each set')
        result[reference.name] = build_signal_reference(reference, paths)
    return result


def scene_set_members(scene):
    scopes = {}
    keys = set()
    for entry in getattr(scene, 'luz_sets', ()):
        if not entry.name.strip() or entry.name in keys:
            raise RuntimeError('Set keys must be nonempty and unique')
        keys.add(entry.name)
        if not entry.collection or entry.collection not in scene.collection.children_recursive:
            raise RuntimeError(f"Choose a collection in this scene for set '{entry.name}'")
        for obj in entry.collection.all_objects:
            if obj in scopes:
                raise RuntimeError(f"'{obj.name}' belongs to multiple sets")
            scopes[obj] = entry.name
    if keys and scene.luz_initial_set not in keys:
        raise RuntimeError('Choose an initial set')
    for obj in scene.objects:
        if obj.parent and scopes.get(obj) != scopes.get(obj.parent):
            raise RuntimeError(f'Parent and child must belong to the same set: {obj.name}')
    return scopes


def export_sets(scene, writer, document):
    paths = writer.scene_paths
    scopes = writer.scopes
    document['initialSet'] = scene.luz_initial_set
    sets = document['sets'] = {}
    for entry in scene.luz_sets:
        key = entry.name
        content = sets[key] = dict(name=entry.label.strip() or key, entities={})
        if entry.camera:
            if entry.camera.type != 'CAMERA' or scopes.get(entry.camera, key) != key:
                raise RuntimeError(f"Choose a shared camera or a camera in '{key}'")
            content['camera'] = resolve_mechanism_path(entry.camera, paths)
        signals = build_scene_signals(scene, paths, scopes, key)
        if signals.keys() & writer.signals.keys():
            raise RuntimeError('Set signals conflict with shared signals')
        if signals:
            content['signals'] = signals
    for obj, path in paths.items():
        if obj in scopes and len(path) == 1:
            sets[scopes[obj]]['entities'][path[0]] = document['entities'].pop(path[0])
    for name, key in writer.collider_sets.items():
        sets[key].setdefault('colliders', {})[name] = document['colliders'].pop(name)
    for key, content in sets.items():
        if not content['entities']:
            raise RuntimeError(f"Set '{key}' contains no exported entities")


def set_layers(context):
    collections = {item.collection: item.name for item in getattr(context.scene, 'luz_sets', ()) if item.collection}

    def walk(layer):
        if layer.collection in collections:
            yield layer, collections[layer.collection]
        for child in layer.children:
            yield from walk(child)

    yield from walk(context.view_layer.layer_collection)


@contextmanager
def show_export_sets(context):
    hidden = [layer for layer, _ in set_layers(context) if layer.hide_viewport]
    try:
        for layer in hidden:
            layer.hide_viewport = False
        if hidden:
            context.view_layer.update()
        yield
    finally:
        for layer in hidden:
            layer.hide_viewport = True
        if hidden:
            context.view_layer.update()


MATERIAL_OVERRIDES = {
    'emission_multiplier': 'EmissionMultiplier',
    'base_color': 'BaseColor',
    'emission_color': 'EmissionColor',
    'roughness': 'Roughness',
    'metallic': 'Metallic',
}


def light_overrides(obj):
    fields = {'intensity': 'Intensity', 'color': 'Color'}
    if obj.type == 'LIGHT' and obj.data.type in ('POINT', 'SPOT'):
        fields['range'] = 'Range'
        if obj.data.type == 'SPOT':
            fields.update(cone_angle='ConeAngle', cone_falloff='ConeFalloff')
    return fields


def export_overrides(behavior, settings, fields):
    for field, suffix in fields.items():
        key = f'active_{field}'
        if getattr(settings, f'override_{key}'):
            value = getattr(settings, key)
            if field.endswith('color'):
                value = list(value)
            elif field.startswith('cone_'):
                value = round5(math.degrees(value))
            behavior['active' + suffix] = value


WALK_ACTIONS = {
    'walk_action': 'walkAction',
    'idle_action': 'idleAction',
    'ascend_action': 'ascendAction',
    'descend_action': 'descendAction',
}


def walk_armature(obj):
    if obj.type == 'MESH':
        return next((modifier.object for modifier in obj.modifiers if modifier.type == 'ARMATURE'), None)
    return None


def is_walk_action(settings, action):
    rig = walk_armature(settings.id_data)
    animation = rig.animation_data if rig else None
    return bool(
        animation
        and (
            animation.action == action
            or any(
                strip.type == 'CLIP' and strip.action == action
                for track in animation.nla_tracks
                for strip in track.strips
            )
        )
    )


def build_mechanisms(obj, paths, node):
    settings_list = getattr(obj, 'luz_mechanisms', ())
    if not settings_list:
        return {}
    node_body = next((c for c in node['components'].values() if isinstance(c, dict) and c.get('type') == 'body'), None)
    has_body = node_body is not None or obj.rigid_body is not None
    for item in settings_list:
        if item.subtype == 'transform' and not has_body:
            continue
        if item.type in ('path', 'crossing') or item.subtype in (
            'magnet',
            'sequence',
            'material',
            'light',
            'audio',
            'message',
            'set',
            'impact',
            'animation',
        ):
            continue
        x, y, z = node['rotation'][:3]
        axes = (x, z) if item.subtype in ('drag', 'walk') else (x, y, z)
        if obj.parent or any(abs(value) > 1e-6 for value in axes):
            requirement = 'only vertical-axis rotation' if item.subtype in ('drag', 'walk') else 'applied rotation'
            raise RuntimeError(f"Mechanism '{obj.name}' must be an unparented object with {requirement}")
    result = {}
    types = set()
    for settings in settings_list:
        name = settings.name
        behavior_type = settings.type
        behavior_subtype = settings.subtype
        if not name.strip() or name in result or name in node['components']:
            raise RuntimeError(f"Mechanism '{obj.name}': component names must be nonempty and unique")
        type_key = (behavior_type, behavior_subtype, settings.material if behavior_subtype == 'material' else None)
        if behavior_subtype not in {item[0] for item in MECHANISM_SUBTYPES.get(behavior_type, [])}:
            raise RuntimeError(f"Mechanism '{obj.name}/{name}': choose a valid Type and Subtype")
        if (
            type_key in types
            and behavior_type not in ('sensor', 'condition')
            and behavior_subtype not in ('audio', 'message', 'set')
        ):
            raise RuntimeError(f"Duplicate {behavior_type}/{behavior_subtype} on '{obj.name}'")
        types.add(type_key)
        behavior = dict(type=behavior_type, subtype=behavior_subtype)
        if behavior_type == 'support':
            if obj.type != 'MESH':
                raise RuntimeError(f"Support surface '{obj.name}' must be a mesh")
            corners = [mathutils.Vector(corner) for corner in obj.bound_box]
            center = sum(corners, mathutils.Vector((0, 0, 0))) / len(corners)
            offset = [round5(center.x * obj.scale.x), round5(-center.y * obj.scale.y)]
            if any(offset):
                behavior['offset'] = offset
            behavior.update(
                halfSize=[obj.dimensions.x / 2, obj.dimensions.y / 2], height=max(c.z for c in corners) * obj.scale.z
            )
            if behavior_subtype == 'conveyor':
                route = conveyor_points(obj, settings.route)
                behavior.update(speed=settings.conveyor_speed, route=route)
                if settings.return_route:
                    returning = conveyor_points(obj, settings.return_route)
                    if returning[0] not in route[:-1] or returning[-1] != route[0]:
                        raise RuntimeError(
                            f"Conveyor '{obj.name}': return path must join the branch point to the start"
                        )
                    behavior['diverter'] = dict(
                        source=build_signal_reference(settings.source, paths),
                        index=route.index(returning[0]),
                        returnRoute=returning,
                    )
        if (behavior_subtype != 'transform' or has_body) and (behavior_type, behavior_subtype) in (
            ('interaction', 'drag'),
            ('interaction', 'tap'),
            ('actuator', 'transform'),
        ):
            shapes = ('cuboid',) if behavior_subtype == 'drag' else ('cuboid', 'cylinder')
            if (
                not node_body
                or node_body['motionType'] not in ('dynamic', 'kinematic')
                or node_body['volume']['type'] not in shapes
            ):
                shape = 'Box' if behavior_subtype == 'drag' else 'Box or Cylinder'
                raise RuntimeError(f"Mechanism '{obj.name}' needs an Active rigid body with {shape} collision")
            if behavior_type == 'actuator' and node_body['motionType'] != 'kinematic':
                raise RuntimeError(f"Transform actuator '{obj.name}' needs Animated enabled")
        if behavior_subtype in ('ray', 'mirror', 'splitter', 'receiver'):

            def direction(vector):
                if not any(vector):
                    raise RuntimeError(f"Zero optical direction on '{obj.name}'")
                return list(transform_vector(transformation_matrix, vector))

            behavior['offset'] = list(transform_vector(transformation_matrix, settings.optical_offset))
            if behavior_subtype == 'ray':
                parts = sorted(settings.segments.all_objects, key=lambda part: part.name) if settings.segments else []
                if not parts or any(
                    part.type != 'MESH' or part.parent or part.luz_mechanisms or part.rigid_body for part in parts
                ):
                    raise RuntimeError(
                        f"Ray '{obj.name}' needs a collection of unparented beam meshes without mechanics or physics"
                    )
                behavior.update(
                    direction=direction(settings.ray_direction),
                    range=settings.ray_range,
                    segmentPaths=[resolve_mechanism_path(part, paths) for part in parts],
                )
            else:
                behavior['radius'] = settings.aperture_radius
                if behavior_subtype == 'splitter':
                    behavior.update(
                        firstDirection=direction(settings.ray_direction),
                        secondDirection=direction(settings.second_direction),
                    )
                    if settings.is_three_way:
                        behavior['thirdDirection'] = direction(settings.third_direction)
                        behavior['acceptanceAngle'] = round(math.degrees(settings.acceptance_angle), 5)
                else:
                    behavior['normal'] = direction(settings.optical_normal)
        elif behavior_type == 'path':
            behavior['points'] = build_path_points(obj)
        elif behavior_type == 'crossing':
            behavior.update(
                fromPath=resolve_path_object(settings.from_path, paths),
                toPath=resolve_path_object(settings.to_path, paths),
                snapAngle=round5(math.degrees(settings.snap_angle)),
                approachClearance=round5(settings.approach_clearance),
                departureClearance=round5(settings.departure_clearance),
            )
            if settings.from_path == settings.to_path:
                raise RuntimeError(f"Crossing '{obj.name}' requires two distinct paths")
            if settings.reveal_surface or settings.occluder:
                if not settings.reveal_surface or not settings.occluder or settings.occluder.type != 'MESH':
                    raise RuntimeError(f"Crossing '{obj.name}' needs both a reveal surface and an occluder mesh")
                if settings.reveal_surface == settings.occluder:
                    raise RuntimeError('The reveal surface and occluder must be distinct')
                behavior.update(
                    revealSurface=build_reveal_surface(settings.reveal_surface),
                    occluderPath=resolve_mechanism_path(settings.occluder, paths),
                )
        elif behavior_subtype == 'walk':
            if obj.rigid_body:
                raise RuntimeError(f"Walker '{obj.name}' cannot have a rigid body")
            behavior.update(
                path=resolve_path_object(settings.walk_path, paths),
                speed=settings.walk_speed,
                stepLength=settings.step_length,
                pickRadius=settings.pick_radius,
            )
            if settings.slope_speed > 0:
                behavior['slopeSpeed'] = settings.slope_speed
            if settings.walk_action and settings.is_step_aligned:
                behavior['isStepAligned'] = True
            for field, key in WALK_ACTIONS.items():
                action = getattr(settings, field)
                if action:
                    if not settings.walk_action or not is_walk_action(settings, action):
                        raise RuntimeError(
                            f"Walker '{obj.name}' needs a Walk action and assigned or NLA clips from its own armature"
                        )
                    behavior[key] = action.name
            for field, key in (
                ('marker', 'markerPath'),
                ('left_leg', 'leftLegPath'),
                ('right_leg', 'rightLegPath'),
                ('left_arm', 'leftArmPath'),
                ('right_arm', 'rightArmPath'),
            ):
                part = getattr(settings, field)
                if part:
                    if (part.parent if field == 'marker' else part.parent != obj) or part == obj or part.rigid_body:
                        raise RuntimeError(f"Invalid {field} on walker '{obj.name}'")
                    behavior[key] = resolve_mechanism_path(part, paths)
        elif behavior_subtype == 'drag':
            if not settings.surface or not any(item.type == 'support' for item in settings.surface.luz_mechanisms):
                raise RuntimeError(f"Drag interaction '{obj.name}' needs a supporting surface")
            behavior.update(
                mode='surface',
                surfacePath=resolve_mechanism_path(settings.surface, paths),
                liftOffset=settings.lift_offset,
                liftDuration=settings.lift_duration,
                settleDuration=settings.settle_duration,
                touchRadius=settings.touch_radius,
                movementAxes=settings.movement_axes,
                snapStep=settings.snap_step,
            )
        elif behavior_subtype == 'animation':
            if not settings.animation_name.strip():
                raise RuntimeError(f"Animation sensor '{obj.name}/{name}' needs an animation name")
            behavior['animation'] = settings.animation_name
            if settings.animation_target == 'model':
                if obj.type != 'MESH':
                    raise RuntimeError(f"Animation sensor '{obj.name}/{name}' requires a mesh for a model animation")
                behavior['model'] = obj.data.name
        elif behavior_subtype == 'impact':
            if not obj.rigid_body or obj.rigid_body.type != 'ACTIVE' or obj.rigid_body.kinematic:
                raise RuntimeError(f"Impact sensor '{obj.name}' requires a dynamic rigid body")
            behavior.update(minimumSpeed=settings.minimum_speed, cooldown=settings.cooldown)
        elif behavior_type == 'sensor':
            accepted = list(settings.accepted.all_objects) if settings.accepted else []
            if not accepted:
                raise RuntimeError(f"Sensor '{obj.name}': choose a nonempty accepted objects collection")
            for target in accepted:
                resolve_mechanism_path(target, paths)
                if not target.rigid_body or target.rigid_body.type != 'ACTIVE':
                    raise RuntimeError(f"Sensor '{obj.name}' requires an Active rigid body on '{target.name}'")
                if settings.is_support_required and not any(item.subtype == 'drag' for item in target.luz_mechanisms):
                    raise RuntimeError(f"Sensor '{obj.name}' requires a drag interaction for support checking")
            extents = settings.sensor_extents
            scaled_offset = [settings.sensor_offset[i] * obj.scale[i] for i in range(3)]
            behavior.update(
                shape=dict(
                    type='box',
                    extents=[
                        extents[0] * abs(obj.scale.x),
                        extents[2] * abs(obj.scale.z),
                        extents[1] * abs(obj.scale.y),
                    ],
                ),
                offset=list(transform_vector(transformation_matrix, scaled_offset)),
                acceptedPaths=sorted(resolve_mechanism_path(target, paths) for target in accepted),
                test=settings.spatial_test,
                minimumCount=settings.minimum_count,
                isReleaseRequired=settings.is_release_required,
                isSupportRequired=settings.is_support_required,
                activationDelay=settings.activation_delay,
                releaseDelay=settings.release_delay,
            )
        elif behavior_subtype == 'sequence':
            names = validate_mechanic_names(settings.steps)
            if settings.initial_step not in names:
                raise RuntimeError(f"Sequence '{obj.name}' needs an initial step")
            steps = []
            for step in settings.steps:
                transitions = []
                for edge in step.transitions:
                    if edge.target not in names:
                        raise RuntimeError(f"Unknown step '{edge.target}' in sequence '{obj.name}'")
                    transitions.append(dict(source=build_signal_reference(edge.source, paths), target=edge.target))
                steps.append(dict(name=step.name, transitions=transitions))
            behavior.update(initialStep=settings.initial_step, steps=steps)
        elif behavior_type == 'condition':
            if not settings.inputs or (settings.operation == 'not' and len(settings.inputs) != 1):
                raise RuntimeError('Signal condition needs inputs; NOT needs exactly one input')
            behavior.update(
                operation=settings.operation,
                inputs=[build_signal_reference(item, paths) for item in settings.inputs],
                isLatched=settings.is_latched,
                activationDelay=settings.activation_delay,
                releaseDelay=settings.release_delay,
            )
        elif behavior_type == 'actuator':
            has_targets = behavior_subtype == 'transform' and bool(settings.targets)
            if behavior_subtype == 'message' and settings.message_trigger == 'sceneStart':
                behavior['source'] = 'sceneStart'
            elif not has_targets:
                behavior['source'] = build_signal_reference(settings.source, paths)
            if behavior_subtype == 'magnet':
                loads = list(settings.accepted.all_objects) if settings.accepted else []
                if not loads:
                    raise RuntimeError('Choose a collection of magnetic loads')
                for load in loads:
                    body = load.rigid_body
                    if (
                        load.parent
                        or not body
                        or body.type != 'ACTIVE'
                        or not body.kinematic
                        or body.collision_shape != 'BOX'
                        or any(item.subtype in ('drag', 'transform', 'walk') for item in load.luz_mechanisms)
                    ):
                        raise RuntimeError(f"Magnet load '{load.name}' must be an independent Animated box")
                behavior.update(
                    acceptedPaths=sorted(resolve_mechanism_path(load, paths) for load in loads),
                    captureDistance=settings.capture_distance,
                )
            elif has_targets:
                if any(item.subtype == 'drag' for item in settings_list):
                    raise RuntimeError('Named transform targets cannot drive a draggable')
                validate_mechanic_names(settings.targets)
                behavior['targets'] = [
                    dict(
                        name=target.name,
                        source=build_signal_reference(target.source, paths),
                        offset=list(transform_vector(transformation_matrix, target.offset)),
                        yawOffset=round(math.degrees(target.yaw_offset), 5),
                    )
                    for target in settings.targets
                ]
            elif behavior_subtype == 'transform':
                if any(item.subtype == 'drag' for item in settings_list) and (
                    not settings.yaw_offset or any(settings.offset)
                ):
                    raise RuntimeError('Dragging only supports a transform actuator with pure yaw')
                behavior['offset'] = list(transform_vector(transformation_matrix, settings.offset))
                if settings.yaw_offset:
                    behavior['yawOffset'] = round(math.degrees(settings.yaw_offset), 5)
                    if settings.is_yaw_incremental:
                        behavior['isYawIncremental'] = True
            elif behavior_subtype == 'message':
                if not settings.message_text.strip():
                    raise RuntimeError(f"Message actuator '{obj.name}/{name}' needs text")
                behavior['text'] = settings.message_text.strip()
                if settings.message_title.strip():
                    behavior['title'] = settings.message_title.strip()
            elif behavior_subtype == 'set':
                if not settings.target_set or settings.target_set not in bpy.context.scene.luz_sets:
                    raise RuntimeError(f"Set actuator '{obj.name}/{name}' needs a registered target set")
                behavior.update(target=settings.target_set, transition=settings.set_transition)
                if settings.set_transition == 'fade':
                    behavior['activationDuration'] = settings.activation_duration
            elif behavior_subtype == 'audio':
                sound = node['components'].get(settings.sound)
                if not isinstance(sound, dict) or sound.get('type') != 'sound':
                    raise RuntimeError(f"Audio actuator '{obj.name}/{name}' needs a sound on this object")
                behavior.update(sound=settings.sound, playback=settings.playback)
            elif behavior_subtype == 'material':
                if obj.type != 'MESH' or not settings.material or not has_material_slot(settings, settings.material):
                    raise RuntimeError(f"Material actuator '{obj.name}': choose a material on this mesh")
                behavior['material'] = settings.material.name
                export_overrides(behavior, settings, MATERIAL_OVERRIDES)
                if settings.enable_emission_sweep:
                    if settings.activation_duration <= 0:
                        raise RuntimeError(f"Material actuator '{obj.name}': emission sweep needs a positive duration")
                    if not obj.data.uv_layers.active:
                        raise RuntimeError(f"Material actuator '{obj.name}': emission sweep needs a UV map")
                    behavior['emissionSweep'] = dict(
                        color=list(settings.sweep_color),
                        intensity=settings.sweep_intensity,
                        center=settings.sweep_center,
                        width=settings.sweep_width,
                    )
            else:
                if obj.type != 'LIGHT':
                    raise RuntimeError(f"Light actuator '{obj.name}' must be a light")
                export_overrides(behavior, settings, light_overrides(obj))
                if obj.data.type == 'SPOT':
                    light = light_component_from_object(obj)
                    angle = behavior.get('activeConeAngle', light['coneAngle'])
                    falloff = behavior.get('activeConeFalloff', light['coneFalloff'])
                    if falloff > angle:
                        raise RuntimeError(f"Light actuator '{obj.name}': cone falloff exceeds cone angle")
            if (
                behavior_subtype not in ('message', 'magnet')
                and settings.activation_duration > 0
                and (behavior_subtype != 'set' or settings.set_transition == 'fade')
            ):
                behavior['activationDuration'] = settings.activation_duration
                behavior['easing'] = settings.easing
        result[name] = dict(type='mechanism', schemaVersion=4, settings=behavior)
    return result


MECHANISM_TYPES = [
    ('support', 'Support', 'Define where objects can rest and move', 100),
    ('path', 'Path', 'Define a route on an open poly curve', 800),
    ('crossing', 'Crossing', 'Connect the ends of two paths', 900),
    ('interaction', 'Interaction', 'Define how a player manipulates an object', 200),
    ('sensor', 'Sensor', 'Detect scene conditions and emit signals', 300),
    ('condition', 'Condition', 'Combine and process signals', 400),
    ('emitter', 'Emitter', 'Trace a beam through the scene', 600),
    ('optic', 'Optic', 'Redirect a beam', 700),
    ('actuator', 'Actuator', 'Drive scene changes from a signal', 500),
]
MECHANISM_SUBTYPES = {
    'path': [('polyline', 'Polyline', 'Use this curve as an ordered path', 18)],
    'crossing': [('perspective', 'Perspective', 'Join paths when their ends align in an orthographic view', 19)],
    'support': [
        ('surface', 'Surface', 'Horizontal rectangular support derived from mesh bounds', 0),
        ('conveyor', 'Conveyor', 'Carry released kinematic boxes along an open poly curve', 9),
    ],
    'emitter': [('ray', 'Ray', 'Trace from the origin through a pool of segment meshes', 12)],
    'optic': [
        ('mirror', 'Mirror', 'Reflect from either side of a circular aperture', 13),
        ('splitter', 'Splitter', 'Send an incoming beam along two local directions', 14),
    ],
    'interaction': [
        ('drag', 'Drag', 'Slide a dynamic or kinematic box over connected support surfaces', 1),
        ('walk', 'Walk', 'Tap to move along a path', 17),
        ('tap', 'Tap', 'Toggle the active signal on a tap or click', 11),
    ],
    'sensor': [
        ('presence', 'Presence', 'Detect accepted objects in a box and emit an active signal', 2),
        ('receiver', 'Receiver', 'Detect a beam hitting the front of a circular aperture', 15),
        ('impact', 'Impact', 'Pulse when this dynamic body hits another surface', 10),
        ('animation', 'Animation', 'Observe playback of a transform or skeletal animation', 22),
    ],
    'condition': [
        ('signal', 'Signal', 'Combine, delay, invert, or latch signals', 3),
        ('sequence', 'Sequence', 'Advance through named steps using ordered signal transitions', 21),
    ],
    'actuator': [
        ('transform', 'Transform', 'Move to a pose using one or more signals', 4),
        ('magnet', 'Magnet', 'Capture the nearest accepted load and carry it with this object', 20),
        ('light', 'Light', 'Set light intensity from a signal', 5),
        ('material', 'Material', 'Set mesh material properties from a signal', 6),
        ('audio', 'Audio', 'Play a sound on a signal edge or while active', 7),
        ('message', 'Message', 'Show a plain text message at scene start or on a signal', 16),
        ('set', 'Set', 'Activate a scene set on a rising signal', 8),
    ],
}


def get_mechanism_subtypes(settings, _context):
    return MECHANISM_SUBTYPES.get(settings.type, [])


def update_mechanism_type(settings, context):
    subtypes = get_mechanism_subtypes(settings, context)
    if subtypes:
        settings.subtype = subtypes[0][0]
    redraw_mechanic_views(settings, context)


SIGNAL_OUTPUTS = [
    ('active', 'Active', 'Active state or fully activated endpoint', 0),
    ('inactive', 'Inactive', 'At the original endpoint', 1),
    ('transition', 'Transition', 'Between endpoints in either direction', 2),
]
MAGNET_OUTPUTS = [
    ('active', 'Active', 'Holding a load', 0),
    ('inactive', 'Inactive', 'Empty magnet', 1),
]
# Retain dynamic enum strings for Blender. Stable values keep references intact when lists are reordered.
NAMED_OUTPUTS = {}


def named_output(prefix, name):
    key = prefix + ':' + name
    if key not in NAMED_OUTPUTS:
        identifier = 100 + (zlib.crc32(key.encode()) & 0x3FFFFFFF)
        NAMED_OUTPUTS[key] = (key, name, prefix.title() + ' ' + name, identifier)
    return NAMED_OUTPUTS[key]


def validate_mechanic_names(entries):
    names = {entry.name for entry in entries}
    if not names or len(names) != len(entries) or any(not name.strip() for name in names):
        raise RuntimeError('Give each step or target a unique, nonempty name')
    return names


ACTIVE_OUTPUT = SIGNAL_OUTPUTS[:1]


WALK_OUTPUTS = [
    ('active', 'Active', 'Reached the final point', 0),
    ('step', 'Step', 'Pulse once per footstep', 4),
]


CROSSING_OUTPUTS = [
    ('aligned', 'Aligned', 'The path ends meet in the current view', 3),
    ('crossing', 'Crossing', 'A walker is traversing this connection', 5),
]


ANIMATION_OUTPUTS = [
    ('started', 'Started', 'Playback starts or restarts', 9),
    ('playing', 'Playing', 'Animation is playing', 10),
    ('completed', 'Completed', 'A one-shot animation reaches the end', 7),
    ('looped', 'Looped', 'A looping animation wraps around', 11),
]


def signal_outputs(item):
    if item.subtype == 'animation':
        return ANIMATION_OUTPUTS
    if item.type == 'crossing':
        return CROSSING_OUTPUTS
    if item.subtype == 'walk':
        return WALK_OUTPUTS
    if item.subtype == 'magnet':
        return MAGNET_OUTPUTS
    if item.subtype == 'sequence':
        return (
            ACTIVE_OUTPUT
            + [('completed', 'Completed', 'Reached a terminal step', 7)]
            + [named_output('step', step.name) for step in item.steps if step.name]
        )
    if item.subtype == 'transform' and item.targets:
        return (
            SIGNAL_OUTPUTS
            + [('atTarget', 'At Target', 'Reached the requested pose, including rest', 8)]
            + [named_output('target', target.name) for target in item.targets if target.name]
        )
    if item.type == 'actuator' and item.subtype in ('transform', 'light', 'material'):
        return SIGNAL_OUTPUTS
    if item.type in ('interaction', 'sensor', 'condition') or item.subtype in ('conveyor', 'ray', 'splitter'):
        return ACTIVE_OUTPUT
    return []


def get_signal_outputs(reference, _context):
    if reference.source:
        item = reference.source.luz_mechanisms.get(reference.mechanic)
        if item:
            return signal_outputs(item) or ACTIVE_OUTPUT
    return ACTIVE_OUTPUT


def search_mechanics(reference, _context, _text):
    if not reference.source:
        return []
    items = reference.source.luz_mechanisms
    counts = Counter(item.name for item in items)
    return [item.name for item in items if item.name.strip() and counts[item.name] == 1 and signal_outputs(item)]


def update_signal_entity(reference, context):
    if reference.mechanic not in search_mechanics(reference, context, ''):
        reference.mechanic = ''
    else:
        reset_output(reference, context)


def reset_output(reference, context):
    reference.output = get_signal_outputs(reference, context)[0][0]


def sound_bytes(clip):
    if not clip:
        raise RuntimeError('Choose a sound clip')
    path = Path(bpy.path.abspath(clip.filepath, library=clip.library))
    extension = path.suffix.lower()
    if extension not in ('.wav', '.mp3'):
        raise RuntimeError(f"Sound '{clip.name}' must be a WAV or MP3")
    if not clip.packed_file and not path.is_file():
        raise RuntimeError(f'Missing sound file: {path}')
    contents = bytes(clip.packed_file.data) if clip.packed_file else path.read_bytes()
    if not contents:
        raise RuntimeError(f'Empty sound file: {clip.name}')
    return extension, contents


def export_sounds(obj, components, directory, document):
    for sound in getattr(obj, 'luz_sounds', ()):
        if not sound.name.strip() or sound.name in components:
            raise RuntimeError(f"Sound '{obj.name}': component names must be nonempty and unique")
        extension, contents = sound_bytes(sound.clip)
        target = Path(directory) / (hashlib.sha256(contents).hexdigest() + extension)
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            target.write_bytes(contents)
        components[sound.name] = dict(
            type='sound',
            clip=document_reference(target, document),
            volume=sound.volume,
            pitch=sound.pitch,
            isSpatial=sound.is_spatial,
            range=sound.range,
        )


class LuzSoundSettings(PropertyGroup):
    name: StringProperty(name='Component name', default='sound')
    clip: PointerProperty(name='Clip', type=bpy.types.Sound)
    volume: FloatProperty(name='Volume', default=1, min=0, soft_max=1)
    pitch: FloatProperty(name='Pitch', default=1, min=0.01, soft_max=2)
    is_spatial: BoolProperty(name='Spatial', default=True)
    range: FloatProperty(name='Range', default=50, min=0.001, unit='LENGTH')


class OBJECT_OT_luz_edit_sound(Operator):
    bl_idname = 'object.luz_edit_sound'
    bl_label = 'Edit Sound'
    bl_options = {'REGISTER', 'UNDO'}
    index: IntProperty(default=-1)

    def execute(self, context):
        sounds = context.object.luz_sounds
        if self.index < 0:
            name = 'sound'
            while name in sounds or name in context.object.luz_mechanisms:
                name += '_'
            sounds.add().name = name
        else:
            stop_preview()
            sounds.remove(self.index)
        return {'FINISHED'}


class OBJECT_OT_luz_open_sound(Operator):
    bl_idname = 'object.luz_open_sound'
    bl_label = 'Open Sound'
    bl_options = {'REGISTER', 'UNDO'}
    index: IntProperty()
    filepath: StringProperty(subtype='FILE_PATH')
    filter_glob: StringProperty(default='*.wav;*.mp3', options={'HIDDEN'})

    def invoke(self, context, _event):
        context.window_manager.fileselect_add(self)
        return {'RUNNING_MODAL'}

    def execute(self, context):
        context.object.luz_sounds[self.index].clip = bpy.data.sounds.load(self.filepath, check_existing=True)
        return {'FINISHED'}


preview_device = None
preview_handle = None


def stop_preview():
    global preview_handle
    if preview_handle:
        preview_handle.stop()
        preview_handle = None


def load_sound_preview(clip):
    import aud

    suffix, contents = sound_bytes(clip)
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / ('preview' + suffix)
        path.write_bytes(contents)
        # Keep decoded audio alive after removing the temporary file.
        return aud.Sound(str(path)).cache()


class OBJECT_OT_luz_preview_sound(Operator):
    bl_idname = 'object.luz_preview_sound'
    bl_label = 'Preview Sound'
    index: IntProperty(default=-1)

    def execute(self, context):
        global preview_device, preview_handle
        import aud

        stop_preview()
        if self.index < 0:
            return {'FINISHED'}
        sound = context.object.luz_sounds[self.index]
        try:
            clip = load_sound_preview(sound.clip)
            if preview_device is None:
                preview_device = aud.Device()
            preview_handle = preview_device.play(clip)
            preview_handle.volume = sound.volume
            preview_handle.pitch = sound.pitch
        except (OSError, RuntimeError, ValueError, aud.error) as error:
            self.report({'ERROR'}, str(error))
            return {'CANCELLED'}
        return {'FINISHED'}


class OBJECT_PT_luz_sounds(Panel):
    bl_label = 'luz Sounds'
    bl_idname = 'OBJECT_PT_luz_sounds'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'object'
    bl_options = {'DEFAULT_CLOSED'}

    @classmethod
    def poll(cls, context):
        return context.object and context.object.type in ('MESH', 'LIGHT', 'CAMERA', 'EMPTY')

    def draw(self, context):
        layout = self.layout
        layout.operator('object.luz_edit_sound', text='Add Sound', icon='ADD')
        for index, sound in enumerate(context.object.luz_sounds):
            box = layout.box()
            row = box.row()
            row.prop(sound, 'name')
            row.operator('object.luz_edit_sound', text='', icon='REMOVE').index = index
            row = box.row(align=True)
            row.template_ID(sound, 'clip')
            row.operator('object.luz_open_sound', text='', icon='FILE_FOLDER').index = index
            row = box.row(align=True)
            row.enabled = bool(sound.clip)
            row.operator('object.luz_preview_sound', text='Play', icon='PLAY').index = index
            row.operator('object.luz_preview_sound', text='Stop', icon='PAUSE').index = -1
            box.prop(sound, 'volume', slider=True)
            box.prop(sound, 'pitch')
            box.prop(sound, 'is_spatial')
            if sound.is_spatial:
                box.prop(sound, 'range')


class LuzSignalReference(PropertyGroup):
    name: StringProperty(name='Signal name')
    source: PointerProperty(name='Entity', type=bpy.types.Object, update=update_signal_entity)
    mechanic: StringProperty(name='Mechanic', search=search_mechanics, search_options={'SORT'}, update=reset_output)
    output: EnumProperty(name='Output', items=get_signal_outputs)


class LuzTransformTarget(PropertyGroup):
    name: StringProperty(name='Target')
    source: PointerProperty(type=LuzSignalReference)
    offset: FloatVectorProperty(name='Offset', size=3, subtype='TRANSLATION', unit='LENGTH')
    yaw_offset: FloatProperty(name='Yaw offset', subtype='ANGLE')


class LuzSequenceTransition(PropertyGroup):
    source: PointerProperty(type=LuzSignalReference)
    target: StringProperty(name='Go to')


class LuzSequenceStep(PropertyGroup):
    name: StringProperty(name='Step')
    transitions: CollectionProperty(type=LuzSequenceTransition)


def redraw_mechanic_views(_settings, context):
    if context and context.window_manager:
        for window in context.window_manager.windows:
            for area in window.screen.areas:
                if area.type in {'VIEW_3D', 'PROPERTIES'}:
                    area.tag_redraw()


def get_sensor_matrix(settings):
    matrix = mathutils.Matrix.Diagonal((*settings.sensor_extents, 1))
    matrix.translation = settings.sensor_offset
    return matrix


def get_sensor_matrix_values(settings):
    return tuple(value for column in get_sensor_matrix(settings).col for value in column)


def set_sensor_matrix_values(settings, values, locked_axes=()):
    matrix = mathutils.Matrix([values[index : index + 4] for index in range(0, 16, 4)]).transposed()
    if not all(math.isfinite(value) for value in values):
        return
    settings.sensor_extents = tuple(
        settings.sensor_extents[axis] if axis in locked_axes else max(0.001, matrix.col[axis].to_3d().length)
        for axis in range(3)
    )
    settings.sensor_offset = tuple(
        settings.sensor_offset[axis] if axis in locked_axes else matrix.translation[axis] for axis in range(3)
    )


def get_sensor_locked_axes(obj, view_rotation):
    direction = view_rotation @ mathutils.Vector((0, 0, 1))
    return tuple(
        axis for axis in range(3) if abs(obj.matrix_world.col[axis].to_3d().normalized().dot(direction)) > 0.999
    )


def set_sensor_gizmo_matrix(gizmo, obj, settings, values):
    view = bpy.context.region_data
    # Coincident front/back handles must not resize the invisible depth axis in orthographic views.
    locked_axes = get_sensor_locked_axes(obj, view.view_rotation) if view else ()
    set_sensor_matrix_values(settings, values, locked_axes)
    gizmo.matrix_offset = get_sensor_matrix(settings)


def get_editable_sensor_index(obj):
    indices = [
        index
        for index, settings in enumerate(obj.luz_mechanisms)
        if settings.subtype == 'presence' and settings.is_sensor_visible
    ]
    return obj.luz_sensor_index if obj.luz_sensor_index in indices else next(iter(indices), -1)


class OBJECT_OT_luz_edit_sensor(Operator):
    bl_idname = 'object.luz_edit_sensor'
    bl_label = 'Edit Box'
    bl_description = 'Show resize handles for this sensor in the 3D viewport (enable viewport gizmos)'
    bl_options = {'REGISTER', 'UNDO'}
    index: IntProperty()

    def execute(self, context):
        obj = context.object
        if not obj or not 0 <= self.index < len(obj.luz_mechanisms):
            return {'CANCELLED'}
        settings = obj.luz_mechanisms[self.index]
        if settings.subtype != 'presence':
            return {'CANCELLED'}
        settings.is_sensor_visible = True
        obj.luz_sensor_index = self.index
        redraw_mechanic_views(settings, context)
        return {'FINISHED'}


class VIEW3D_GGT_luz_sensors(GizmoGroup):
    bl_idname = 'VIEW3D_GGT_luz_sensors'
    bl_label = 'luz Presence Sensors'
    bl_space_type = 'VIEW_3D'
    bl_region_type = 'WINDOW'
    bl_options = {'3D', 'PERSISTENT', 'SHOW_MODAL_ALL'}

    @classmethod
    def poll(cls, context):
        return (
            context.mode == 'OBJECT'
            and context.space_data.overlay.show_overlays
            and any(
                settings.subtype == 'presence' and settings.is_sensor_visible
                for obj in context.visible_objects
                for settings in obj.luz_mechanisms
            )
        )

    def setup(self, context):
        self.sensor_gizmos = {}
        self.refresh(context)

    def refresh(self, context):
        sensors = {
            (obj.as_pointer(), settings.as_pointer()): (obj, settings, index)
            for obj in context.visible_objects
            for index, settings in enumerate(obj.luz_mechanisms)
            if settings.subtype == 'presence' and settings.is_sensor_visible
        }
        for key in list(self.sensor_gizmos):
            if key not in sensors:
                self.gizmos.remove(self.sensor_gizmos.pop(key)[0])
        for key, (obj, settings, index) in sensors.items():
            if key not in self.sensor_gizmos:
                gizmo = self.gizmos.new('GIZMO_GT_cage_3d')
                gizmo.dimensions = (2, 2, 2)
                gizmo.transform = {'TRANSLATE', 'SCALE'}
                gizmo.color = (0.1, 0.75, 1.0)
                gizmo.alpha = 0.7
                gizmo.color_highlight = (1.0, 0.8, 0.2)
                gizmo.alpha_highlight = 1
                gizmo.line_width = 1.5
                gizmo.use_draw_modal = True
                gizmo.use_undo = True
                gizmo.target_set_handler(
                    'matrix',
                    get=lambda settings=settings: get_sensor_matrix_values(settings),
                    set=lambda values, settings=settings, obj=obj, gizmo=gizmo: set_sensor_gizmo_matrix(
                        gizmo, obj, settings, values
                    ),
                )
                self.sensor_gizmos[key] = (gizmo, obj, settings, index)
            else:
                self.sensor_gizmos[key] = (self.sensor_gizmos[key][0], obj, settings, index)
        self.draw_prepare(context)

    def draw_prepare(self, context):
        for gizmo, obj, settings, index in self.sensor_gizmos.values():
            is_editable = (
                obj == context.object
                and obj.select_get()
                and obj.is_editable
                and not obj.hide_select
                and get_editable_sensor_index(obj) == index
            )
            gizmo.hide_select = not is_editable
            gizmo.draw_style = 'CIRCLE' if is_editable else 'BOX'
            gizmo.matrix_basis = obj.matrix_world
            if not gizmo.is_modal:
                gizmo.matrix_offset = get_sensor_matrix(settings)


def has_material_slot(settings, material):
    return any(slot.material == material for slot in settings.id_data.material_slots)


def restore_set_render(entry, context):
    collection = entry.render_hidden_by_isolation
    if collection:
        if collection.is_editable:
            collection.hide_render = False
        entry.render_hidden_by_isolation = None


class LuzSceneSet(PropertyGroup):
    name: StringProperty(name='Key')
    label: StringProperty(name='Name')
    collection: PointerProperty(name='Collection', type=bpy.types.Collection, update=restore_set_render)
    render_hidden_by_isolation: PointerProperty(type=bpy.types.Collection, options={'HIDDEN'})
    camera: PointerProperty(name='Camera', type=bpy.types.Object, poll=lambda self, obj: obj.type == 'CAMERA')


class LuzMechanicsSettings(PropertyGroup):
    message_trigger: EnumProperty(
        name='Trigger',
        items=[
            ('signal', 'Signal', 'Show when the connected signal becomes active'),
            (
                'sceneStart',
                'Scene Start',
                'Show once on the first simulation step after loading or restarting the scene',
            ),
        ],
        default='signal',
    )
    message_title: StringProperty(name='Title', description='Optional dialog title')
    message_text: StringProperty(name='Text', description='Plain text to display in the dialog')
    target_set: StringProperty(name='Target Set')
    set_transition: EnumProperty(
        name='Transition', items=[('instant', 'Instant', 'Switch immediately'), ('fade', 'Fade', 'Fade through black')]
    )

    name: StringProperty(name='Mechanic name', default='mechanic')
    type: EnumProperty(name='Type', items=MECHANISM_TYPES, update=update_mechanism_type)
    subtype: EnumProperty(name='Subtype', items=get_mechanism_subtypes, update=redraw_mechanic_views)
    animation_target: EnumProperty(
        name='Target',
        items=[
            ('object', 'Object', 'Transform animation on this object'),
            ('model', 'Model', 'Skeletal animation on this mesh'),
        ],
    )
    animation_name: StringProperty(name='Animation', description='Name of the exported clip on this object or model')
    sound: StringProperty(name='Sound')
    playback: EnumProperty(
        name='Playback',
        items=[
            ('onActivate', 'On Activate', 'Play once when the signal switches on'),
            ('onDeactivate', 'On Deactivate', 'Play once when the signal switches off'),
            ('whileActive', 'While Active', 'Loop as long as the signal is on'),
        ],
    )
    optical_offset: FloatVectorProperty(name='Optical center', size=3, subtype='TRANSLATION', unit='LENGTH')
    aperture_radius: FloatProperty(name='Radius', subtype='DISTANCE', min=0.001, default=0.4)
    optical_normal: FloatVectorProperty(name='Normal', size=3, default=(0, -1, 0))
    ray_direction: FloatVectorProperty(name='Direction', size=3, default=(0, 1, 0))
    second_direction: FloatVectorProperty(name='Second direction', size=3, default=(1, 0, 0))
    is_three_way: BoolProperty(
        name='Three-way splitter',
        description='Accept a beam through any aligned channel and send it down the other two',
    )
    third_direction: FloatVectorProperty(name='Third direction', size=3, default=(0, -1, 0))
    acceptance_angle: FloatProperty(
        name='Acceptance angle',
        subtype='ANGLE',
        min=math.radians(0.01),
        max=math.pi / 2,
        default=math.radians(6),
        description='Maximum angle between a channel and the direction toward the incoming beam',
    )
    ray_range: FloatProperty(name='Range', subtype='DISTANCE', min=0.001, default=20)
    segments: PointerProperty(
        name='Beam segments',
        type=bpy.types.Collection,
        description='One unparented, unit-length mesh along local Z per span, in name order',
    )
    surface: PointerProperty(name='Starting surface', type=bpy.types.Object)
    conveyor_speed: FloatProperty(name='Speed', default=1.5, min=0.001, unit='VELOCITY')
    walk_path: PointerProperty(name='Path', type=bpy.types.Object, poll=is_path_object, description='Starting path')
    from_path: PointerProperty(
        name='From path', type=bpy.types.Object, poll=is_path_object, description='Use the final point of this path'
    )
    to_path: PointerProperty(
        name='To path', type=bpy.types.Object, poll=is_path_object, description='Use the first point of this path'
    )
    reveal_surface: PointerProperty(
        name='Reveal surface',
        type=bpy.types.Object,
        poll=lambda self, obj: obj.type == 'MESH'
        and len(obj.data.polygons) == 1
        and len(obj.data.polygons[0].vertices) == 4,
        description='A flat quad defining the span of the starting landing to keep visible as the camera turns',
    )
    occluder: PointerProperty(
        name='Occluder',
        type=bpy.types.Object,
        poll=lambda self, obj: obj.type == 'MESH',
        description='Draw this mesh behind the starting landing during the overlap, without changing its shadows',
    )
    walk_speed: FloatProperty(name='Speed', default=1.6, min=0.001, unit='VELOCITY')
    slope_speed: FloatProperty(
        name='Slope Speed',
        description='Speed on ascending and descending path segments. Zero uses Speed',
        default=0.0,
        min=0.0,
        unit='VELOCITY',
    )
    step_length: FloatProperty(name='Step length', default=0.48, min=0.001, subtype='DISTANCE')
    pick_radius: FloatProperty(name='Tap radius', default=0.75, min=0.001, subtype='DISTANCE')
    approach_clearance: FloatProperty(
        name='Approach clearance',
        min=0,
        subtype='DISTANCE',
        description='Distance before the join on From path where the walker cannot stop, in either direction',
    )
    departure_clearance: FloatProperty(
        name='Departure clearance',
        min=0,
        subtype='DISTANCE',
        description='Distance after the join on To path where the walker cannot stop, in either direction',
    )
    snap_angle: FloatProperty(name='Snap angle', default=math.radians(10), min=0, max=math.pi / 4, subtype='ANGLE')
    marker: PointerProperty(name='Destination marker', type=bpy.types.Object)
    is_step_aligned: BoolProperty(
        name='Align to steps',
        description='Place path points at tread centers. Stop on inclined path points and fit whole steps to each span',
    )
    walk_action: PointerProperty(name='Walk action', type=bpy.types.Action, poll=is_walk_action)
    idle_action: PointerProperty(name='Idle action', type=bpy.types.Action, poll=is_walk_action)
    ascend_action: PointerProperty(name='Ascend action', type=bpy.types.Action, poll=is_walk_action)
    descend_action: PointerProperty(name='Descend action', type=bpy.types.Action, poll=is_walk_action)
    left_leg: PointerProperty(name='Left leg', type=bpy.types.Object)
    right_leg: PointerProperty(name='Right leg', type=bpy.types.Object)
    left_arm: PointerProperty(name='Left arm', type=bpy.types.Object)
    right_arm: PointerProperty(name='Right arm', type=bpy.types.Object)
    route: PointerProperty(name='Delivery path', type=bpy.types.Object, poll=lambda self, obj: obj.type == 'CURVE')
    return_route: PointerProperty(name='Return path', type=bpy.types.Object, poll=lambda self, obj: obj.type == 'CURVE')
    lift_offset: FloatProperty(
        name='Grab lift offset',
        default=0.08,
        min=0,
        unit='LENGTH',
        description='Visual lift in world units while held; zero disables it without changing support or collision rules',
    )
    lift_duration: FloatProperty(
        name='Lift Duration',
        default=0.18,
        min=0,
        unit='TIME',
        description='Seconds to reach the grab lift offset; zero lifts instantly',
    )
    settle_duration: FloatProperty(
        name='Settle Duration',
        default=0.14,
        min=0,
        unit='TIME',
        description='Seconds to return to the supported height after release; zero settles instantly',
    )
    touch_radius: FloatProperty(
        name='Touch pickup radius',
        default=28,
        min=0,
        description='Touch assistance radius in CSS pixels around the body center; zero requires a direct hit',
    )
    movement_axes: EnumProperty(
        name='Movement axes',
        items=[
            ('xz', 'X and Y', 'Move along both horizontal world axes'),
            ('x', 'X only', 'Move along Blender world X (luz X)'),
            ('z', 'Y only', 'Move along Blender world Y (luz Z)'),
        ],
        default='xz',
    )
    snap_step: FloatProperty(
        name='Grid snap step',
        default=0,
        min=0,
        unit='LENGTH',
        description='World-space grid spacing from the initial object position; zero disables snapping',
    )
    targets: CollectionProperty(type=LuzTransformTarget)
    steps: CollectionProperty(type=LuzSequenceStep)
    initial_step: StringProperty(name='Initial step')
    capture_distance: FloatProperty(
        name='Capture distance',
        min=0.0001,
        default=0.1,
        unit='LENGTH',
        description='Maximum distance from this origin to the load origin',
    )
    accepted: PointerProperty(name='Accepted objects', type=bpy.types.Collection)
    source: PointerProperty(type=LuzSignalReference)
    inputs: CollectionProperty(type=LuzSignalReference)
    operation: EnumProperty(
        name='Operation',
        items=[
            ('all', 'All', 'Every input is active'),
            ('any', 'Any', 'At least one input is active'),
            ('not', 'Not', 'Invert one input'),
        ],
    )
    is_latched: BoolProperty(name='Latch until reset')
    is_sensor_visible: BoolProperty(name='Show detection box', default=True, update=redraw_mechanic_views)
    minimum_speed: FloatProperty(
        name='Minimum Speed',
        unit='VELOCITY',
        min=0.001,
        default=0.9,
        description='Minimum closing speed along the contact normal',
    )
    cooldown: FloatProperty(
        name='Cooldown', unit='TIME', min=0, default=0.18, description='Minimum interval between impact pulses'
    )
    sensor_extents: FloatVectorProperty(
        name='Box half-size', size=3, default=(0.5, 0.5, 0.5), min=0.001, subtype='XYZ', update=redraw_mechanic_views
    )
    sensor_offset: FloatVectorProperty(
        name='Box offset', size=3, subtype='TRANSLATION', unit='LENGTH', update=redraw_mechanic_views
    )
    spatial_test: EnumProperty(
        name='Detection test',
        items=[
            ('center', 'Center', 'Body center inside box'),
            ('footPoint', 'Foot point', 'Bottom center inside box'),
            ('overlap', 'Overlap', 'Body intersects box'),
            ('contained', 'Contained', 'Entire body inside box'),
        ],
    )
    minimum_count: IntProperty(name='Minimum objects', default=1, min=1)
    is_release_required: BoolProperty(name='Require released objects')
    is_support_required: BoolProperty(
        name='Require support',
        description='Accepted objects must have Interaction / Drag and rest on a support surface',
    )
    is_yaw_incremental: BoolProperty(
        name='Incremental yaw',
        description='Turn by the yaw offset in the same direction each time the signal switches on or off',
    )
    yaw_offset: FloatProperty(
        name='Yaw offset',
        subtype='ANGLE',
        description='Rotate around the vertical axis through the object origin and carry supported objects',
    )
    offset: FloatVectorProperty(name='Active offset', size=3, default=(0, 0, 2), subtype='TRANSLATION', unit='LENGTH')
    activation_duration: FloatProperty(
        name='Activation duration',
        description='Time for a full transition in either direction. Zero switches instantly',
        default=0,
        min=0,
        unit='TIME',
        precision=3,
    )
    easing: EnumProperty(
        name='Easing',
        description='Activation curve, played in reverse on release',
        items=[
            ('linear', 'Linear', 'Change at a constant rate'),
            ('easeIn', 'Ease In', 'Start slowly and accelerate'),
            ('easeOut', 'Ease Out', 'Start quickly and decelerate'),
            ('easeInOut', 'Ease In Out', 'Start and finish slowly'),
        ],
        default='linear',
    )
    activation_delay: FloatProperty(name='Activation delay', default=0, min=0, unit='TIME')
    release_delay: FloatProperty(name='Release delay', default=0, min=0, unit='TIME')
    override_active_color: BoolProperty(name='Color', description='Override the light when active')
    active_color: FloatVectorProperty(name='Color', subtype='COLOR', size=3, min=0, max=1, default=(1, 1, 1))
    override_active_range: BoolProperty(name='Range', description='Override the light when active')
    active_range: FloatProperty(name='Range', unit='LENGTH', min=0.001, default=6)
    override_active_cone_angle: BoolProperty(name='Cone angle', description='Override the light when active')
    active_cone_angle: FloatProperty(
        name='Cone angle', subtype='ANGLE', min=math.radians(0.01), max=math.radians(179.99), default=math.radians(90)
    )
    override_active_cone_falloff: BoolProperty(name='Cone falloff', description='Override the light when active')
    active_cone_falloff: FloatProperty(
        name='Cone falloff', subtype='ANGLE', min=0, max=math.radians(179.99), default=math.radians(10)
    )
    override_active_intensity: BoolProperty(name='Intensity', description='Override the light when active')
    override_active_emission_multiplier: BoolProperty(
        name='Emission multiplier', description='Override the material graph when active'
    )
    active_intensity: FloatProperty(name='Active intensity', default=5, min=0)
    material: PointerProperty(name='Material', type=bpy.types.Material, poll=has_material_slot)
    override_active_base_color: BoolProperty(name='Base color', description='Override the material graph when active')
    active_base_color: FloatVectorProperty(name='Base color', subtype='COLOR', size=3, min=0, max=1, default=(1, 1, 1))
    override_active_emission_color: BoolProperty(
        name='Emission color', description='Override the material graph when active'
    )
    active_emission_color: FloatVectorProperty(
        name='Emission color', subtype='COLOR', size=3, min=0, max=1, default=(1, 1, 1)
    )
    override_active_roughness: BoolProperty(name='Roughness', description='Override the material graph when active')
    active_roughness: FloatProperty(name='Roughness', min=0, max=1, default=0.5)
    override_active_metallic: BoolProperty(name='Metallic', description='Override the material graph when active')
    active_metallic: FloatProperty(name='Metallic', min=0, max=1, default=0)
    enable_emission_sweep: BoolProperty(
        name='Emission sweep', description='Sweep along U from 0 to 1 once on activation'
    )
    sweep_color: FloatVectorProperty(name='Sweep color', subtype='COLOR', size=3, min=0, max=1, default=(1, 1, 1))
    sweep_intensity: FloatProperty(name='Intensity', default=3, min=0)
    sweep_center: FloatProperty(name='Center V', default=0.5, precision=3)
    sweep_width: FloatProperty(name='Width (UV)', default=0.02, min=0.0001, precision=4)
    active_emission_multiplier: FloatProperty(name='Active emission multiplier', default=4, min=0)


class OBJECT_OT_luz_add_mechanism(Operator):
    bl_idname = 'object.luz_add_mechanism'
    bl_label = 'Add Mechanic'
    bl_options = {'REGISTER', 'UNDO'}
    type: EnumProperty(items=MECHANISM_TYPES)

    def execute(self, context):
        collection = context.object.luz_mechanisms
        names = {item.name for item in collection}
        item = collection.add()
        item.type = self.type
        name = self.type
        index = 2
        while name in names:
            name = f'{self.type}{index}'
            index += 1
        item.name = name
        return {'FINISHED'}


class OBJECT_OT_luz_remove_mechanism(Operator):
    bl_idname = 'object.luz_remove_mechanism'
    bl_label = 'Remove Mechanic'
    bl_options = {'REGISTER', 'UNDO'}
    index: IntProperty()

    def execute(self, context):
        context.object.luz_mechanisms.remove(self.index)
        return {'FINISHED'}


class SCENE_OT_luz_edit_signal(Operator):
    bl_idname = 'scene.luz_edit_signal'
    bl_label = 'Edit Signal Connections'
    bl_options = {'REGISTER', 'UNDO'}
    mechanism_index: IntProperty(default=-1)
    index: IntProperty(default=-1)

    def execute(self, context):
        collection = (
            context.scene.luz_signals
            if self.mechanism_index < 0
            else context.object.luz_mechanisms[self.mechanism_index].inputs
        )
        if self.index < 0:
            reference = collection.add()
            reference.name = f'signal{len(collection)}'
        else:
            collection.remove(self.index)
        return {'FINISHED'}


def draw_signal_reference(layout, reference):
    layout.prop(reference, 'source')
    choices = search_mechanics(reference, None, '')
    row = layout.row()
    row.enabled = bool(choices)
    row.prop(reference, 'mechanic')
    row = layout.row()
    row.enabled = reference.mechanic in choices
    row.prop(reference, 'output')


class OBJECT_OT_luz_edit_mechanic_list(Operator):
    bl_idname = 'object.luz_edit_mechanic_list'
    bl_label = 'Edit Mechanic List'
    bl_options = {'REGISTER', 'UNDO'}
    mechanic: IntProperty()
    step: IntProperty(default=-1)
    index: IntProperty(default=-1)
    move: IntProperty(default=0)

    def execute(self, context):
        settings = context.object.luz_mechanisms[self.mechanic]
        if self.step >= 0:
            entries = settings.steps[self.step].transitions
        else:
            entries = settings.steps if settings.subtype == 'sequence' else settings.targets
        if self.move:
            entries.move(self.index, self.index + self.move)
        elif self.index >= 0:
            entries.remove(self.index)
        else:
            entry = entries.add()
            if self.step < 0:
                label = 'Step' if settings.subtype == 'sequence' else 'Target'
                number = len(entries)
                while f'{label} {number}' in entries:
                    number += 1
                entry.name = f'{label} {number}'
                if settings.subtype == 'sequence' and len(entries) == 1:
                    settings.initial_step = entry.name
        return {'FINISHED'}


def draw_mechanic_list(box, settings, index):
    def button(layout, text, icon, item=-1, step=-1, move=0):
        op = layout.operator('object.luz_edit_mechanic_list', text=text, icon=icon)
        op.mechanic, op.index, op.step, op.move = index, item, step, move

    if settings.subtype == 'transform':
        for i, target in enumerate(settings.targets):
            group = box.box()
            row = group.row(align=True)
            row.prop(target, 'name')
            button(row, '', 'REMOVE', i)
            draw_signal_reference(group, target.source)
            group.prop(target, 'offset')
            group.prop(target, 'yaw_offset')
        button(box, 'Add Target', 'ADD')
        return
    box.prop_search(settings, 'initial_step', settings, 'steps')
    for i, step in enumerate(settings.steps):
        group = box.box()
        row = group.row(align=True)
        row.prop(step, 'name')
        button(row, '', 'REMOVE', i)
        for j, transition in enumerate(step.transitions):
            edge = group.box()
            row = edge.row(align=True)
            row.label(text=f'When {j + 1}')
            if j:
                button(row, '', 'TRIA_UP', j, i, -1)
            if j + 1 < len(step.transitions):
                button(row, '', 'TRIA_DOWN', j, i, 1)
            button(row, '', 'REMOVE', j, i)
            draw_signal_reference(edge, transition.source)
            edge.prop_search(transition, 'target', settings, 'steps')
        button(group, 'Add Transition', 'ADD', step=i)
    button(box, 'Add Step', 'ADD')


class OBJECT_PT_luz_mechanics(Panel):
    bl_label = 'luz Mechanics'
    bl_idname = 'OBJECT_PT_luz_mechanics'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'object'

    @classmethod
    def poll(cls, context):
        return context.object is not None

    def draw(self, context):
        layout = self.layout
        layout.operator_menu_enum('object.luz_add_mechanism', 'type', text='Add Mechanic')
        for index, settings in enumerate(context.object.luz_mechanisms):
            box = layout.box()
            row = box.row()
            row.prop(settings, 'name')
            row.operator('object.luz_remove_mechanism', text='', icon='X').index = index
            box.prop(settings, 'type')
            box.prop(settings, 'subtype')
            behavior_type = settings.type
            behavior_subtype = settings.subtype
            if behavior_type == 'support':
                box.label(text='Horizontal support from mesh bounds.')
                if behavior_subtype == 'conveyor':
                    box.prop(settings, 'conveyor_speed')
                    box.prop(settings, 'route')
                    box.prop(settings, 'return_route')
                    if settings.return_route:
                        box.label(text='Divert to delivery when active')
                        draw_signal_reference(box, settings.source)
            elif behavior_subtype in ('ray', 'mirror', 'splitter', 'receiver'):
                box.prop(settings, 'optical_offset')
                if behavior_subtype == 'ray':
                    box.prop(settings, 'ray_range')
                    box.prop(settings, 'segments')
                else:
                    box.prop(settings, 'aperture_radius')
                if behavior_subtype in ('ray', 'splitter'):
                    box.prop(settings, 'ray_direction')
                    if behavior_subtype == 'splitter':
                        box.prop(settings, 'second_direction')
                        box.prop(settings, 'is_three_way')
                        if settings.is_three_way:
                            box.prop(settings, 'third_direction')
                            box.prop(settings, 'acceptance_angle')
                else:
                    box.prop(settings, 'optical_normal')
            elif behavior_type == 'path':
                if context.object.type != 'CURVE':
                    box.label(text='Add Path to an open poly curve', icon='ERROR')
                else:
                    try:
                        points = build_path_points(context.object)
                        box.label(text=f'{len(points)} points')
                    except RuntimeError as error:
                        box.label(text=str(error), icon='ERROR')
            elif behavior_type == 'crossing':
                for field in (
                    'from_path',
                    'to_path',
                    'snap_angle',
                    'approach_clearance',
                    'departure_clearance',
                    'reveal_surface',
                    'occluder',
                ):
                    box.prop(settings, field)
            elif behavior_subtype == 'walk':
                for field in (
                    'walk_path',
                    'walk_speed',
                    'slope_speed',
                    'step_length',
                    'pick_radius',
                    'marker',
                ):
                    box.prop(settings, field)
                if walk_armature(context.object) or any(getattr(settings, field) for field in WALK_ACTIONS):
                    for field in WALK_ACTIONS:
                        box.prop(settings, field)
                if settings.walk_action:
                    box.prop(settings, 'is_step_aligned')
                else:
                    for field in ('left_leg', 'right_leg', 'left_arm', 'right_arm'):
                        box.prop(settings, field)
            elif behavior_subtype == 'drag':
                box.label(text='Movement: Surface')
                box.prop(settings, 'surface')
                box.prop(settings, 'lift_offset')
                box.prop(settings, 'lift_duration')
                box.prop(settings, 'settle_duration')
                box.prop(settings, 'touch_radius')
                box.prop(settings, 'movement_axes')
                box.prop(settings, 'snap_step')
            elif behavior_subtype == 'animation':
                box.prop(settings, 'animation_target')
                box.prop(settings, 'animation_name')
            elif behavior_subtype == 'impact':
                box.prop(settings, 'minimum_speed')
                box.prop(settings, 'cooldown')
            elif behavior_type == 'sensor':
                row = box.row()
                row.prop(settings, 'is_sensor_visible')
                row.operator(
                    'object.luz_edit_sensor', depress=get_editable_sensor_index(context.object) == index
                ).index = index
                box.label(text='Drag box handles in the viewport to resize.')
                for field in (
                    'sensor_extents',
                    'sensor_offset',
                    'accepted',
                    'spatial_test',
                    'minimum_count',
                    'is_release_required',
                    'is_support_required',
                ):
                    box.prop(settings, field)
            elif behavior_subtype == 'sequence':
                draw_mechanic_list(box, settings, index)
            elif behavior_type == 'condition':
                box.prop(settings, 'operation')
                box.prop(settings, 'is_latched')
                for input_index, reference in enumerate(settings.inputs):
                    connection = box.box()
                    draw_signal_reference(connection, reference)
                    operator = connection.operator('scene.luz_edit_signal', text='Remove Input', icon='REMOVE')
                    operator.mechanism_index = index
                    operator.index = input_index
                box.operator('scene.luz_edit_signal', text='Add Input', icon='ADD').mechanism_index = index
            elif behavior_type == 'actuator':
                if behavior_subtype == 'message':
                    box.prop(settings, 'message_trigger')
                if (behavior_subtype != 'message' or settings.message_trigger == 'signal') and not (
                    behavior_subtype == 'transform' and settings.targets
                ):
                    draw_signal_reference(box, settings.source)
                if behavior_subtype == 'magnet':
                    box.prop(settings, 'accepted')
                    box.prop(settings, 'capture_distance')
                elif behavior_subtype == 'transform':
                    if not settings.targets:
                        box.prop(settings, 'offset')
                        box.prop(settings, 'yaw_offset')
                        if settings.yaw_offset:
                            box.prop(settings, 'is_yaw_incremental')
                    draw_mechanic_list(box, settings, index)
                elif behavior_subtype == 'audio':
                    box.prop_search(settings, 'sound', context.object, 'luz_sounds')
                    box.prop(settings, 'playback')
                elif behavior_subtype == 'message':
                    box.prop(settings, 'message_title')
                    box.prop(settings, 'message_text')
                    continue
                elif behavior_subtype == 'set':
                    box.prop_search(settings, 'target_set', context.scene, 'luz_sets')
                    box.prop(settings, 'set_transition')
                    if settings.set_transition == 'instant':
                        continue
                if behavior_subtype != 'magnet':
                    box.prop(settings, 'activation_duration')
                    row = box.row()
                    row.enabled = settings.activation_duration > 0
                    row.prop(settings, 'easing')
                if behavior_subtype in ('light', 'material'):
                    if behavior_subtype == 'material':
                        box.prop(settings, 'material')
                        sweep = box.box()
                        sweep.prop(settings, 'enable_emission_sweep')
                        if settings.enable_emission_sweep:
                            if settings.activation_duration <= 0:
                                sweep.label(text='Set a positive activation duration', icon='ERROR')
                            for key in ('sweep_color', 'sweep_intensity', 'sweep_center', 'sweep_width'):
                                sweep.prop(settings, key)
                        fields = MATERIAL_OVERRIDES
                    else:
                        fields = light_overrides(context.object)
                    group = box.box()
                    group.label(text='When active')
                    for field in fields:
                        key = f'active_{field}'
                        toggle = f'override_{key}'
                        row = group.row(align=True)
                        row.prop(settings, toggle)
                        if getattr(settings, toggle):
                            row.prop(settings, key, text='', slider=field in ('roughness', 'metallic'))
            if behavior_subtype in ('presence', 'signal'):
                box.prop(settings, 'activation_delay')
                box.prop(settings, 'release_delay')
            if signal_outputs(settings):
                box.label(text='Outputs: ' + ', '.join(item[1] for item in signal_outputs(settings)))
            if (behavior_subtype != 'transform' or context.object.rigid_body) and (behavior_type, behavior_subtype) in (
                ('interaction', 'drag'),
                ('interaction', 'tap'),
                ('actuator', 'transform'),
            ):
                shape = 'Box' if behavior_subtype == 'drag' else 'Box or Cylinder'
                motion = 'Active / Animated' if behavior_subtype == 'transform' else 'Active'
                box.label(text=f'Rigid Body: {motion} / {shape}', icon='INFO')


class SCENE_PT_luz_signals(Panel):
    bl_label = 'luz Signals'
    bl_idname = 'SCENE_PT_luz_signals'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'scene'

    def draw(self, context):
        self.layout.label(text='Named outputs exposed to the application.')
        for index, reference in enumerate(context.scene.luz_signals):
            box = self.layout.box()
            box.prop(reference, 'name')
            draw_signal_reference(box, reference)
            box.operator('scene.luz_edit_signal', text='Remove Signal', icon='REMOVE').index = index
        self.layout.operator('scene.luz_edit_signal', text='Add Signal', icon='ADD')


class SCENE_OT_luz_edit_set(Operator):
    bl_idname = 'scene.luz_edit_set'
    bl_label = 'Edit Scene Sets'
    bl_options = {'REGISTER', 'UNDO'}
    action: EnumProperty(items=[(k, k.title(), '') for k in ('add', 'remove', 'isolate', 'show')])
    index: IntProperty(default=-1)

    def execute(self, context):
        scene = context.scene
        sets = scene.luz_sets
        if self.action == 'add':
            index = 1
            while f'set{index}' in sets:
                index += 1
            entry = sets.add()
            entry.name = f'set{index}'
            if len(sets) == 1:
                scene.luz_initial_set = entry.name
        elif self.action == 'remove':
            restore_set_render(sets[self.index], context)
            for layer, key in set_layers(context):
                if key == sets[self.index].name:
                    layer.hide_viewport = False
            sets.remove(self.index)
            if scene.luz_initial_set not in sets:
                scene.luz_initial_set = sets[0].name if sets else ''
        else:
            entry = sets[self.index] if self.action == 'isolate' else None
            for item in sets:
                collection = item.collection
                if not entry or item == entry:
                    restore_set_render(item, context)
                elif collection and collection.is_editable and not collection.hide_render:
                    item.render_hidden_by_isolation = collection
                    collection.hide_render = True
            for layer, key in set_layers(context):
                layer.hide_viewport = bool(entry and key != entry.name)
            if entry and entry.camera:
                scene.camera = entry.camera
            context.view_layer.update()
        return {'FINISHED'}


class SCENE_PT_luz_sets(Panel):
    bl_label = 'luz Sets'
    bl_idname = 'SCENE_PT_luz_sets'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'scene'

    def draw(self, context):
        scene = context.scene
        layout = self.layout
        if scene.luz_sets:
            layout.prop_search(scene, 'luz_initial_set', scene, 'luz_sets')
        for index, entry in enumerate(scene.luz_sets):
            box = layout.box()
            for field in ('name', 'label', 'collection', 'camera'):
                box.prop(entry, field)
            row = box.row(align=True)
            for action, text, icon in [('isolate', 'Isolate Set', 'HIDE_OFF'), ('remove', 'Remove', 'REMOVE')]:
                button = row.operator('scene.luz_edit_set', text=text, icon=icon)
                button.action = action
                button.index = index
        row = layout.row(align=True)
        row.operator('scene.luz_edit_set', text='Add Set', icon='ADD').action = 'add'
        if scene.luz_sets:
            row.operator('scene.luz_edit_set', text='Show All', icon='HIDE_OFF').action = 'show'


class LuzCameraNavigation(PropertyGroup):
    mode: EnumProperty(
        name='Mode',
        items=[('free', 'Free', 'Look and move freely'), ('orbit', 'Orbit', 'Rotate around a fixed world point')],
        default='free',
        options=set(),
    )
    pivot: FloatVectorProperty(
        name='Pivot',
        subtype='TRANSLATION',
        unit='LENGTH',
        description='World position in Blender coordinates',
        options=set(),
    )
    minimum_pitch: FloatProperty(
        name='Minimum Pitch',
        subtype='ANGLE',
        min=math.radians(-89.99),
        max=math.radians(89.99),
        default=math.radians(-85),
        description='Lowest viewing angle from horizontal. Negative angles look down',
        options=set(),
    )
    maximum_pitch: FloatProperty(
        name='Maximum Pitch',
        subtype='ANGLE',
        min=math.radians(-89.99),
        max=math.radians(89.99),
        default=math.radians(-30),
        description='Highest viewing angle from horizontal',
        options=set(),
    )
    minimum_distance: FloatProperty(name='Minimum Distance', subtype='DISTANCE', min=0.0001, default=1, options=set())
    maximum_distance: FloatProperty(name='Maximum Distance', subtype='DISTANCE', min=0.0001, default=100, options=set())
    minimum_orthographic_scale: FloatProperty(
        name='Minimum Orthographic Scale',
        description='Smallest visible span, in the same units as the camera’s Orthographic Scale',
        min=0.0001,
        default=1,
        options=set(),
    )
    maximum_orthographic_scale: FloatProperty(
        name='Maximum Orthographic Scale',
        description='Largest visible span, in the same units as the camera’s Orthographic Scale',
        min=0.0001,
        default=100,
        options=set(),
    )
    pan_limit: FloatProperty(
        name='Pan Limit',
        subtype='PERCENTAGE',
        min=0,
        max=100,
        default=70,
        description='How far the pivot can move from the screen center toward each edge. Zero locks it to the center',
        options=set(),
    )
    vertical_pan_limit: FloatProperty(
        name='Vertical Cap',
        subtype='PERCENTAGE',
        min=0,
        max=100,
        default=25,
        description='Additional maximum vertical pan as a percentage of camera distance or orthographic viewport height',
        options=set(),
    )


class LuzObjectSettings(PropertyGroup):
    preview_only: BoolProperty(
        name='Exclude from export', get=get_property('luz_preview_only', False), set=set_property('luz_preview_only')
    )
    continuous_collision: BoolProperty(
        name='Continuous collision detection',
        get=get_property('luz_continuous_collision', False),
        set=set_property('luz_continuous_collision'),
    )
    initial_animation: StringProperty(
        name='Startup animation',
        get=get_property('luz_initial_animation', ''),
        set=set_property('luz_initial_animation'),
    )
    loop_animation: BoolProperty(
        name='Loop animations by default',
        get=get_property('luz_loop_animation', False),
        set=set_property('luz_loop_animation'),
    )
    power_scale: FloatProperty(
        name='Power multiplier',
        min=0,
        precision=4,
        get=get_property('luz_power_scale', lambda obj: float(obj.data.get('luz_power_scale', 1.0))),
        set=set_property('luz_power_scale'),
    )
    shadow_softness: FloatProperty(
        name='Shadow softness',
        min=0,
        get=get_property(
            'luz_shadow_softness',
            lambda obj: float(obj.data.get('luz_shadow_softness', getattr(obj.data, 'spot_blend', 1.0))),
        ),
        set=set_property('luz_shadow_softness'),
    )


class LuzActionSettings(PropertyGroup):
    def get_playback(self):
        if 'luz_loop_animation' not in self.id_data:
            return 0
        return 1 if self.id_data['luz_loop_animation'] else 2

    def set_playback(self, value):
        if value == 0:
            if 'luz_loop_animation' in self.id_data:
                del self.id_data['luz_loop_animation']
        else:
            self.id_data['luz_loop_animation'] = value == 1

    playback: EnumProperty(
        name='Action playback',
        items=[
            ('inherit', 'Object default', 'Use the object loop setting'),
            ('loop', 'Loop', 'Repeat the action'),
            ('once', 'Once', 'Play the action once'),
        ],
        get=get_playback,
        set=set_playback,
    )


def export_atmosphere(world, camera=None):
    settings = getattr(world, 'luz', None)
    atmosphere = {}
    if not settings:
        return atmosphere
    if settings.align_to_viewport:
        if camera is None:
            raise RuntimeError('Set an active scene camera to align the background to the viewport')
        # The sky uses view axes directly, with no entity-space camera correction.
        pose = mathutils.Matrix(transformation_matrix).to_4x4() @ camera.matrix_world
        rotation = pose.to_quaternion()
        atmosphere['viewportAnchor'] = dict(
            translation=list(pose.translation), rotation=[rotation.x, rotation.y, rotation.z, rotation.w]
        )
    if settings.enable_aurora:
        atmosphere['aurora'] = dict(
            color=list(settings.aurora_color),
            secondaryColor=list(settings.aurora_secondary_color),
            intensity=settings.aurora_intensity,
            elevation=round5(math.degrees(settings.aurora_elevation)),
            rotation=round5(math.degrees(settings.aurora_rotation)),
            speed=settings.aurora_speed,
        )
    if settings.enable_stardust:
        atmosphere['stardust'] = dict(
            color=list(settings.stardust_color), density=settings.stardust_density, speed=settings.stardust_speed
        )
    if settings.enable_height_fog:
        atmosphere['heightFog'] = dict(
            color=list(settings.fog_color),
            height=settings.fog_height,
            depth=settings.fog_depth,
            opacity=settings.fog_opacity,
            backgroundDistance=settings.fog_background_distance,
        )
    return atmosphere


class LuzWorldSettings(PropertyGroup):
    background_image: PointerProperty(name='Image', type=bpy.types.Image)
    background_fit: EnumProperty(
        name='Fit',
        items=[
            ('cover', 'Cover', 'Fill the viewport and crop the image around its center'),
            ('contain', 'Contain', 'Show the entire image with black margins'),
            ('stretch', 'Stretch', 'Resize the image to match the viewport exactly'),
        ],
        default='cover',
    )
    background_intensity: FloatProperty(
        name='Intensity', min=0, default=1, description='Background image brightness in linear space'
    )

    align_to_viewport: BoolProperty(
        name='Align background to viewport',
        description='Keep the sky and its height fog framed by the camera pose saved at export',
    )
    enable_aurora: BoolProperty(name='Aurora')
    aurora_color: FloatVectorProperty(name='Color', subtype='COLOR', size=3, min=0, max=1, default=(0.025, 0.23, 0.31))
    aurora_secondary_color: FloatVectorProperty(
        name='Secondary color', subtype='COLOR', size=3, min=0, max=1, default=(0.19, 0.06, 0.44)
    )
    aurora_intensity: FloatProperty(name='Intensity', min=0, default=1)
    aurora_elevation: FloatProperty(name='Elevation', subtype='ANGLE', min=-math.pi / 2, max=math.pi / 2, default=0)
    aurora_rotation: FloatProperty(name='Rotation', subtype='ANGLE', default=0)
    aurora_speed: FloatProperty(
        name='Speed', default=1, description='Time multiplier. Set to zero to freeze the curtain'
    )
    enable_stardust: BoolProperty(name='Stardust')
    stardust_color: FloatVectorProperty(name='Color', subtype='COLOR', size=3, min=0, max=1, default=(0.52, 0.7, 1))
    stardust_density: FloatProperty(name='Density', min=0, max=1, default=0.28)
    stardust_speed: FloatProperty(
        name='Speed', default=1, description='Time multiplier. A negative value reverses drift'
    )
    enable_height_fog: BoolProperty(name='Height Fog')
    fog_color: FloatVectorProperty(name='Color', subtype='COLOR', size=3, min=0, max=1, default=(0.03, 0.045, 0.12))
    fog_height: FloatProperty(name='Top height', unit='LENGTH', description='World Z where the fog begins')
    fog_depth: FloatProperty(
        name='Depth', unit='LENGTH', min=0.001, default=6, description='Vertical distance to reach full opacity'
    )
    fog_opacity: FloatProperty(name='Opacity', default=1, min=0, max=1)
    fog_background_distance: FloatProperty(
        name='Background distance',
        unit='LENGTH',
        min=0.001,
        default=25,
        description='View depth used for fog on the sky',
    )

    background_mode: EnumProperty(
        name='Camera background',
        items=[
            ('auto', 'From World nodes', 'Read the supported World setup'),
            ('environment', 'Environment', 'Show the environment behind geometry'),
            ('black', 'Black', 'Use a black backdrop and retain environment reflections'),
            ('image', 'Image', 'Show a 2D image fixed to the viewport and retain environment lighting'),
        ],
        get=get_enum_property('luz_background_mode', ('auto', 'environment', 'black', 'image')),
        set=set_enum_property('luz_background_mode', ('auto', 'environment', 'black', 'image')),
    )
    diffuse_mode: EnumProperty(
        name='Diffuse environment lighting',
        items=[
            ('auto', 'From World nodes', 'Read the supported World setup'),
            ('enabled', 'Enabled', 'Use the environment for diffuse lighting'),
            ('disabled', 'Disabled', 'Use the environment only for reflections'),
        ],
        get=get_enum_property('luz_diffuse_mode', ('auto', 'enabled', 'disabled')),
        set=set_enum_property('luz_diffuse_mode', ('auto', 'enabled', 'disabled')),
    )


class EXPORT_OT_luz_again(Operator):
    """Export the active scene to its saved destination using its saved options"""

    bl_idname = 'export_scene.luz_again'
    bl_label = 'luz Export Again'
    bl_options = {'REGISTER'}

    @classmethod
    def poll(cls, context):
        return context.scene is not None and bool(context.scene.luz_export.filepath)

    def execute(self, context):
        settings = context.scene.luz_export
        return bpy.ops.export_scene.luz_model(
            'EXEC_DEFAULT', **{name: getattr(settings, name) for name in EXPORT_OPTION_NAMES}
        )


class SCENE_OT_open_luz(Operator):
    bl_idname = 'scene.open_luz'
    bl_label = 'Open in luz'

    def execute(self, context):
        settings = context.scene.luz_export
        if not settings.filepath:
            return bpy.ops.export_scene.luz_model('INVOKE_DEFAULT', open_studio=True)
        if not Path(bpy.path.abspath(settings.filepath)).is_file():
            if 'FINISHED' not in bpy.ops.export_scene.luz_again():
                return {'CANCELLED'}
        from uuid import uuid4

        from . import studio

        project = context.scene.get('luz_studio_project') or str(uuid4())
        context.scene['luz_studio_project'] = project
        try:
            studio.open_connection(bpy.path.abspath(settings.filepath), project)
        except (OSError, RuntimeError, ValueError) as error:
            self.report({'ERROR'}, str(error))
            return {'CANCELLED'}
        return {'FINISHED'}


class SCENE_PT_luz_interaction(Panel):
    bl_label = 'luz Interaction'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'scene'

    def draw(self, context):
        self.layout.prop(context.scene, 'luz_rigid_body_interaction_enabled')


class SCENE_PT_luz_export(Panel):
    bl_label = 'luz Export'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'scene'

    def draw(self, context):
        settings = context.scene.luz_export
        layout = self.layout
        for name in ('filepath', 'only_visible', 'apply_modifiers', 'bake_animation'):
            layout.prop(settings, name)
        if settings.bake_animation:
            for name in EXPORT_OPTION_NAMES[4:]:
                layout.prop(settings, name)
        layout.operator('export_scene.luz_model', text='Export As…')
        layout.operator('export_scene.luz_again', text='Export Again')
        layout.operator('scene.open_luz')


class OBJECT_PT_luz_export(Panel):
    bl_label = 'luz Export'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'object'

    @classmethod
    def poll(cls, context):
        return context.object is not None

    def draw(self, context):
        obj = context.object
        self.layout.prop(obj.luz, 'preview_only')
        if obj.rigid_body:
            self.layout.prop(obj.luz, 'continuous_collision')
        self.layout.prop_search(obj.luz, 'initial_animation', bpy.data, 'actions')
        self.layout.prop(obj.luz, 'loop_animation')
        action = obj.animation_data.action if obj.animation_data else None
        if action:
            self.layout.prop(action.luz, 'playback', text=action.name)


class DATA_PT_luz_navigation(Panel):
    bl_label = 'luz Navigation'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'data'

    @classmethod
    def poll(cls, context):
        return context.object is not None and context.object.type == 'CAMERA'

    def draw(self, context):
        obj = context.object
        settings = obj.luz_navigation
        layout = self.layout
        layout.use_property_split = True
        layout.use_property_decorate = False
        layout.prop(settings, 'mode')
        if settings.mode != 'orbit':
            return
        if obj.data.type not in ('PERSP', 'ORTHO'):
            layout.label(text='Orbit requires a perspective or orthographic lens', icon='ERROR')
        if camera_tracking_constraint(obj):
            layout.label(text='Track To overrides navigation', icon='INFO')
        layout.prop(settings, 'pivot')
        for field in ('pitch', 'orthographic_scale' if obj.data.type == 'ORTHO' else 'distance'):
            column = layout.column(align=True)
            column.alert = getattr(settings, 'minimum_' + field) > getattr(settings, 'maximum_' + field)
            column.prop(settings, 'minimum_' + field)
            column.prop(settings, 'maximum_' + field)
        layout.prop(settings, 'pan_limit')
        layout.prop(settings, 'vertical_pan_limit')


class LuzStylization(PropertyGroup):
    style: EnumProperty(
        name='Style',
        items=[
            ('none', 'None', 'Use the material as authored'),
            ('charcoal', 'Charcoal', 'Draw an opaque surface in dry charcoal'),
        ],
        default='none',
        options=set(),
    )
    grain_strength: FloatProperty(name='Grain Strength', subtype='FACTOR', min=0, max=1, default=0.35, options=set())
    hatching_strength: FloatProperty(
        name='Hatching Strength', subtype='FACTOR', min=0, max=1, default=0.65, options=set()
    )
    hatching_angle: FloatProperty(
        name='Hatching Angle', subtype='ANGLE', min=-math.pi, max=math.pi, default=math.radians(55), options=set()
    )
    contour_width: FloatProperty(
        name='Contour Width',
        description='Width in render pixels. Zero disables the contour pass',
        subtype='PIXEL',
        min=0,
        max=6,
        default=1.5,
        options=set(),
    )
    contour_irregularity: FloatProperty(
        name='Contour Irregularity', subtype='FACTOR', min=0, max=1, default=0.6, options=set()
    )
    smudge_strength: FloatProperty(name='Smudge Strength', subtype='FACTOR', min=0, max=1, default=0.1, options=set())
    glow_strength: FloatProperty(
        name='Glow Strength',
        description='Soft blue-violet light around the visible silhouette',
        subtype='FACTOR',
        min=0,
        max=1,
        default=0,
        options=set(),
    )
    sparkle_strength: FloatProperty(
        name='Sparkle Strength',
        description='Slowly glinting silver flecks around the visible silhouette',
        subtype='FACTOR',
        min=0,
        max=1,
        default=0,
        options=set(),
    )


class MATERIAL_PT_luz_stylization(Panel):
    bl_label = 'luz Stylization'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'material'

    @classmethod
    def poll(cls, context):
        return context.material is not None

    def draw(self, context):
        style = context.material.luz_stylization
        layout = self.layout
        layout.use_property_split = True
        layout.use_property_decorate = False
        layout.prop(style, 'style')
        if style.style == 'charcoal':
            layout.prop(style, 'grain_strength')
            layout.prop(style, 'hatching_strength')
            layout.prop(style, 'hatching_angle')
            layout.prop(style, 'contour_width')
            contour = layout.column()
            contour.enabled = style.contour_width > 0
            contour.prop(style, 'contour_irregularity')
            contour.prop(style, 'smudge_strength')
            contour.prop(style, 'glow_strength')
            contour.prop(style, 'sparkle_strength')


class DATA_PT_luz_light(Panel):
    bl_label = 'luz Lighting'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'data'

    @classmethod
    def poll(cls, context):
        return context.object is not None and context.object.type == 'LIGHT'

    def draw(self, context):
        self.layout.prop(context.object.luz, 'power_scale')
        self.layout.prop(context.object.luz, 'shadow_softness')


class WORLD_PT_luz_environment(Panel):
    bl_label = 'luz Environment'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'world'

    @classmethod
    def poll(cls, context):
        return context.world is not None

    def draw(self, context):
        settings = context.world.luz
        self.layout.prop(settings, 'background_mode')
        if settings.background_mode == 'image':
            self.layout.template_ID(settings, 'background_image', open='image.open')
            self.layout.prop(settings, 'background_fit')
            self.layout.prop(settings, 'background_intensity')
        self.layout.prop(settings, 'diffuse_mode')
        self.layout.label(text='Lighting comes from World nodes.')


class WORLD_PT_luz_atmosphere(Panel):
    bl_label = 'luz Atmosphere'
    bl_space_type = 'PROPERTIES'
    bl_region_type = 'WINDOW'
    bl_context = 'world'
    bl_options = {'DEFAULT_CLOSED'}

    @classmethod
    def poll(cls, context):
        return context.world is not None

    def draw(self, context):
        settings = context.world.luz
        if settings.background_mode == 'image':
            self.layout.prop(settings, 'align_to_viewport', text='Align atmosphere to viewport')
        else:
            self.layout.prop(settings, 'align_to_viewport')
        for toggle, fields in (
            (
                'enable_aurora',
                (
                    'aurora_color',
                    'aurora_secondary_color',
                    'aurora_intensity',
                    'aurora_elevation',
                    'aurora_rotation',
                    'aurora_speed',
                ),
            ),
            ('enable_stardust', ('stardust_color', 'stardust_density', 'stardust_speed')),
            ('enable_height_fog', ('fog_color', 'fog_height', 'fog_depth', 'fog_opacity', 'fog_background_distance')),
        ):
            group = self.layout.box()
            group.prop(settings, toggle)
            if getattr(settings, toggle):
                for field in fields:
                    group.prop(settings, field)


class EXPORT_OT_luz_model(Operator):
    """Export scene meshes as a luz model plus a scene with camera and light entities"""

    bl_idname = 'export_scene.luz_model'
    bl_label = 'luz Scene (.scene.json)'
    bl_options = {'PRESET'}
    open_studio: BoolProperty(options={'HIDDEN', 'SKIP_SAVE'})

    bake_animation: BoolProperty(
        name='Export animation',
        description='Export animation from the selected source; other properties use the first scene frame',
        default=False,
    )
    animation_source: EnumProperty(
        name='Animation Source',
        items=[
            ('timeline', 'Timeline', 'Export evaluated object and skeletal animation over the scene timeline'),
            (
                'actions',
                'Action clips',
                'Export referenced actions as separate clips; a single object clip plays automatically',
            ),
        ],
        default='timeline',
    )
    in_place: BoolProperty(
        name='Animate in place',
        description='Remove horizontal root travel while preserving height, rotation, and limb motion',
        default=False,
    )
    animation_translation_tolerance: FloatProperty(
        name='Translation tolerance',
        description='Maximum position error in Blender distance units when reducing baked keys',
        default=DEFAULT_ANIMATION_TOLERANCES['translation'],
        min=0,
        precision=6,
    )
    animation_rotation_tolerance: FloatProperty(
        name='Rotation tolerance',
        description='Maximum angular error in degrees when reducing baked keys',
        default=DEFAULT_ANIMATION_TOLERANCES['rotation'],
        min=0,
        precision=4,
        subtype='ANGLE',
        unit='ROTATION',
    )
    animation_scale_tolerance: FloatProperty(
        name='Scale tolerance',
        description='Maximum per-axis scale error when reducing baked keys',
        default=DEFAULT_ANIMATION_TOLERANCES['scale'],
        min=0,
        precision=6,
    )

    filepath: StringProperty(
        name='File Path',
        description='File path for exporting the luz scene',
        subtype='FILE_PATH',
        options={'PATH_SUPPORTS_BLEND_RELATIVE'},
    )

    only_visible: BoolProperty(
        name='Only visible objects',
        description='Export visible objects and the transform ancestors they require',
        default=False,
    )

    apply_modifiers: BoolProperty(
        name='Apply modifiers',
        description='Apply modifiers to the mesh before exporting',
        default=True,
    )

    def execute(self, context):
        scene_path = ensure_extension(bpy.path.abspath(self.filepath), '.scene.json')
        if not self.filepath:
            self.report({'ERROR'}, 'Choose an export destination first')
            return {'CANCELLED'}
        try:
            export_luz_scene(
                context,
                scene_path,
                only_visible=self.only_visible,
                apply_modifiers=self.apply_modifiers,
                bake_animation=self.bake_animation,
                animation_tolerances={
                    'translation': self.animation_translation_tolerance,
                    'rotation': self.animation_rotation_tolerance,
                    'scale': self.animation_scale_tolerance,
                },
                animation_source=self.animation_source,
                in_place=self.in_place,
            )
        except (RuntimeError, OSError) as error:
            self.report({'ERROR'}, str(error))
            return {'CANCELLED'}
        self.report({'INFO'}, f'luz scene exported to {scene_path}')
        if self.open_studio:
            return bpy.ops.scene.open_luz()
        return {'FINISHED'}

    def invoke(self, context, event):
        for name in EXPORT_OPTION_NAMES:
            if not self.properties.is_property_set(name):
                setattr(self, name, getattr(context.scene.luz_export, name))
        # Suggest a name based on the blend file
        if not self.filepath:
            if bpy.data.filepath:
                base = bpy.path.basename(bpy.data.filepath)
                base_no_ext = os.path.splitext(base)[0]
                default_scene = base_no_ext + '.scene.json'
                default_scene_path = os.path.join(os.path.dirname(bpy.data.filepath), default_scene)
            else:
                default_scene = 'editor.scene.json'
                default_scene_path = os.path.join(os.path.expanduser('~'), default_scene)

            self.filepath = default_scene_path

        context.window_manager.fileselect_add(self)
        return {'RUNNING_MODAL'}

    def draw(self, context):
        layout = self.layout
        layout.prop(self, 'filepath', text='Scene Path')
        layout.prop(self, 'only_visible')
        layout.prop(self, 'apply_modifiers')
        layout.prop(self, 'bake_animation')
        if self.bake_animation:
            layout.prop(self, 'animation_source')
            layout.prop(self, 'in_place')
            layout.prop(self, 'animation_translation_tolerance')
            layout.prop(self, 'animation_rotation_tolerance')
            layout.prop(self, 'animation_scale_tolerance')


class EXPORT_OT_luz_entity(Operator):
    """Export the active object and its descendants as a reusable entity asset"""

    bl_idname = 'export_scene.luz_entity'
    bl_label = 'luz Entity (.entity.json)'
    bl_options = {'PRESET'}

    filepath: StringProperty(name='File Path', subtype='FILE_PATH', options={'PATH_SUPPORTS_BLEND_RELATIVE'})
    only_visible: BoolProperty(name='Only visible objects', default=False)
    apply_modifiers: BoolProperty(name='Apply modifiers', default=True)
    bake_animation: BoolProperty(
        name='Export animation',
        description='Export animation from the selected source; other properties use the first scene frame',
        default=False,
    )
    animation_source: EnumProperty(
        name='Animation Source',
        items=[
            ('timeline', 'Timeline', 'Export evaluated object and skeletal animation over the scene timeline'),
            (
                'actions',
                'Action clips',
                'Export referenced actions as separate clips; a single object clip plays automatically',
            ),
        ],
        default='timeline',
    )
    in_place: BoolProperty(
        name='Animate in place',
        description='Remove horizontal root travel while preserving height, rotation, and limb motion',
        default=False,
    )
    animation_translation_tolerance: FloatProperty(
        name='Translation tolerance',
        description='Maximum position error in Blender distance units when reducing baked keys',
        default=DEFAULT_ANIMATION_TOLERANCES['translation'],
        min=0,
        precision=6,
    )
    animation_rotation_tolerance: FloatProperty(
        name='Rotation tolerance',
        description='Maximum angular error in degrees when reducing baked keys',
        default=DEFAULT_ANIMATION_TOLERANCES['rotation'],
        min=0,
        precision=4,
        subtype='ANGLE',
        unit='ROTATION',
    )
    animation_scale_tolerance: FloatProperty(
        name='Scale tolerance',
        description='Maximum per-axis scale error when reducing baked keys',
        default=DEFAULT_ANIMATION_TOLERANCES['scale'],
        min=0,
        precision=6,
    )

    def execute(self, context):
        try:
            export_luz_entity(
                context,
                bpy.path.abspath(self.filepath),
                self.only_visible,
                self.apply_modifiers,
                self.bake_animation,
                {
                    'translation': self.animation_translation_tolerance,
                    'rotation': self.animation_rotation_tolerance,
                    'scale': self.animation_scale_tolerance,
                },
                animation_source=self.animation_source,
                in_place=self.in_place,
            )
        except (RuntimeError, OSError) as error:
            self.report({'ERROR'}, str(error))
            return {'CANCELLED'}
        return {'FINISHED'}

    def invoke(self, context, event):
        if not context.active_object:
            self.report({'ERROR'}, 'Select an active object to export')
            return {'CANCELLED'}
        if not self.filepath:
            self.filepath = os.path.join(
                os.path.dirname(bpy.data.filepath), context.active_object.name + '.entity.json'
            )
        context.window_manager.fileselect_add(self)
        return {'RUNNING_MODAL'}

    def draw(self, context):
        self.layout.prop(self, 'only_visible')
        self.layout.prop(self, 'apply_modifiers')
        self.layout.prop(self, 'bake_animation')
        if self.bake_animation:
            self.layout.prop(self, 'animation_source')
            self.layout.prop(self, 'in_place')
            self.layout.prop(self, 'animation_translation_tolerance')
            self.layout.prop(self, 'animation_rotation_tolerance')
            self.layout.prop(self, 'animation_scale_tolerance')


# ---------------------------------------------------------------------------
# Registration & menu
# ---------------------------------------------------------------------------


def menu_func_export(self, context):
    self.layout.operator(EXPORT_OT_luz_entity.bl_idname, text='luz Entity (.entity.json)')
    self.layout.operator(EXPORT_OT_luz_model.bl_idname, text='luz Scene (.scene.json)')


classes = (
    LuzExportSettings,
    LuzStylization,
    MATERIAL_PT_luz_stylization,
    LuzObjectSettings,
    LuzCameraNavigation,
    LuzSoundSettings,
    OBJECT_OT_luz_edit_sound,
    OBJECT_OT_luz_open_sound,
    OBJECT_OT_luz_preview_sound,
    OBJECT_PT_luz_sounds,
    LuzSignalReference,
    LuzTransformTarget,
    LuzSequenceTransition,
    LuzSequenceStep,
    OBJECT_OT_luz_edit_mechanic_list,
    LuzSceneSet,
    LuzMechanicsSettings,
    SCENE_OT_luz_edit_set,
    SCENE_PT_luz_sets,
    VIEW3D_GGT_luz_sensors,
    OBJECT_OT_luz_edit_sensor,
    OBJECT_OT_luz_add_mechanism,
    OBJECT_OT_luz_remove_mechanism,
    SCENE_OT_luz_edit_signal,
    SCENE_PT_luz_signals,
    OBJECT_PT_luz_mechanics,
    LuzActionSettings,
    LuzWorldSettings,
    EXPORT_OT_luz_model,
    EXPORT_OT_luz_entity,
    EXPORT_OT_luz_again,
    SCENE_OT_open_luz,
    SCENE_PT_luz_interaction,
    SCENE_PT_luz_export,
    OBJECT_PT_luz_export,
    DATA_PT_luz_navigation,
    DATA_PT_luz_light,
    WORLD_PT_luz_environment,
    WORLD_PT_luz_atmosphere,
)


def register():
    from bpy.utils import register_class

    for cls in classes:
        register_class(cls)
    bpy.types.Material.luz_stylization = PointerProperty(type=LuzStylization)
    bpy.types.Scene.luz_export = PointerProperty(type=LuzExportSettings)
    bpy.types.Scene.luz_rigid_body_interaction_enabled = BoolProperty(
        name='Pick up and push rigid bodies',
        description='Allow direct control of dynamic rigid bodies in Studio. Collisions and drag mechanics stay active',
        default=True,
        options=set(),
    )
    bpy.types.Object.luz_sounds = CollectionProperty(type=LuzSoundSettings)
    bpy.types.Object.luz_mechanisms = CollectionProperty(type=LuzMechanicsSettings)
    bpy.types.Object.luz_sensor_index = IntProperty(default=-1, options={'SKIP_SAVE'}, update=redraw_mechanic_views)
    bpy.types.Scene.luz_signals = CollectionProperty(type=LuzSignalReference)
    bpy.types.Scene.luz_sets = CollectionProperty(type=LuzSceneSet)
    bpy.types.Scene.luz_initial_set = StringProperty(name='Initial Set')
    bpy.types.Object.luz = PointerProperty(type=LuzObjectSettings)
    bpy.types.Object.luz_navigation = PointerProperty(type=LuzCameraNavigation)
    bpy.types.Action.luz = PointerProperty(type=LuzActionSettings)
    bpy.types.World.luz = PointerProperty(type=LuzWorldSettings)
    bpy.types.TOPBAR_MT_file_export.append(menu_func_export)


def unregister():
    from bpy.utils import unregister_class

    if __package__:
        from . import studio

        studio.close_connection()
    bpy.types.TOPBAR_MT_file_export.remove(menu_func_export)
    del bpy.types.World.luz
    del bpy.types.Action.luz
    del bpy.types.Object.luz_sensor_index
    stop_preview()
    del bpy.types.Object.luz_sounds
    del bpy.types.Object.luz_mechanisms
    del bpy.types.Scene.luz_initial_set
    del bpy.types.Scene.luz_sets
    del bpy.types.Scene.luz_signals
    del bpy.types.Object.luz_navigation
    del bpy.types.Object.luz
    del bpy.types.Scene.luz_rigid_body_interaction_enabled
    del bpy.types.Scene.luz_export
    del bpy.types.Material.luz_stylization
    for cls in reversed(classes):
        unregister_class(cls)
