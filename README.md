<img src="docs/assets/logo.png" alt="luz" width="260" />

luz (pronounced [ˈluθ] or [ˈlus], Spanish for _light_) is a 3D game engine for the web, written from scratch in TypeScript and WebGL 2.0.

## Built with luz

[![Hover Tank firing its cannon, with blue thrusters reflected on the floor](docs/assets/hover-tank.jpg)](https://studio.luzjs.dev/hover-tank)

The **[Hover Tank](https://studio.luzjs.dev/hover-tank)** scene above demonstrates the engine’s physics-based lighting and shadows, key-framed animation, and signal-based mechanics system.

Interactive behavior can be configured directly in Blender by connecting sensors, conditions and actuators. Here, firing the cannon triggers the recoil animation, sound effects, muzzle flash and sparks.

<p align="center">
  <a href="https://studio.luzjs.dev/cell-circuit"><img src="docs/assets/cell-circuit.jpg" width="49%" alt="Cell Circuit — a rotating cradle between pressure plates in The Pivot" /></a>
  <a href="https://studio.luzjs.dev/the-space-between"><img src="docs/assets/the-space-between.jpg" width="49%" alt="The Space Between — a traveler facing two disconnected staircases in The Loop" /></a>
</p>

**[Cell Circuit](https://studio.luzjs.dev/cell-circuit)** is a physics-based 3D puzzle game built with luz. You guide an energy cell through a series of chambers by figuring out how mechanical, optical and magnetic components interact.

The puzzles combine rigid-body simulation with the engine’s signal-based mechanics system. Sensors, conditions and actuators are connected directly in Blender to define interactive behavior.

**[The Space Between](https://studio.luzjs.dev/the-space-between)** is a perspective-based 3D puzzle game built with luz. You guide a traveler through a series of seemingly impossible staircases by manipulating the camera’s perspective.

The illusion relies on orthographic projection, which keeps objects the same size regardless of their distance from the camera. From just the right angle, two staircases separated in 3D space appear to form a continuous path.

[Signal-based mechanics](packages/mechanics/README.md) · [Screen-space reflections](packages/graphics/README.md#screen-space-reflections) · [Walking and perspective crossings](packages/mechanics/README.md#walking-and-perspective-crossings)

## Overview

The [renderer](packages/graphics/README.md) supports physically based lighting, dynamic shadows, bloom, screen-space reflections and image backgrounds. The engine uses hierarchical space partitioning to determine visibility and supports rigid-body simulation with continuous collision detection and response.

The engine bundle includes its runtime dependencies, shaders and lookup textures.
The engine uses [tsm](https://github.com/matthiasferch/tsm) for vectors, matrices and
quaternions. Applications can import these classes and `Epsilon` directly from
`luz`. The standalone package includes the implementation and TypeScript declarations.

Applications supply assets and their user interface. Optional [browser adapters](packages/browser/README.md)
provide image decoding and an animation loop. Custom decoders and scheduling are supported.

## Getting started

Use Node.js 24.8 or newer in the 24.x line (`.nvmrc`) and install dependencies from the repository root:

```sh
npm ci
npm run build:engine:production
```

The resulting `dist/` directory contains an ES module bundle (`index.mjs`), portable
TypeScript declarations, and a package entry point. Import the classes and helpers
you need with named imports, such as `import { Scene, Camera } from 'luz'`.

Browsers can resolve `luz` through an import map. Bundlers and Node.js use the package
exports. The `@luz/*` directories are internal workspace packages. Separate
npm package publishing is not (yet) supported.

## Releases and studio

Download the versioned engine package and Blender extension from [GitHub Releases](https://github.com/matthiasferch/luz/releases). The engine package contains the runtime, TypeScript declarations, scene schemas, and third-party notices. Install the release tarball with npm and import from `luz`.

Run `npm run build:release` to build both artifacts locally in `dist/`. Push a version tag matching the root package version (for example `v0.1.0`) to publish them after the engine and browser checks pass.

Open [luz studio](https://studio.luzjs.dev/) to preview a Blender export, inspect scene properties or try the games and demos above.

## Development checks

Maintain the math classes in `tsm`. To update them in luz, use the prebuilt
`.tgz` asset from a [tsm release](https://github.com/matthiasferch/tsm/releases)
for `dependencies.tsm` in the root [`package.json`](package.json). The npm override
keeps every workspace on that release. Run `npm install` at the repository root
and commit the updated lockfile so npm can verify the download.
Run `npm run test:distribution` to check the bundled runtime and declarations.

For the complete source checks, install Python, PowerShell 7 (`pwsh`), and `tar`,
then install the pinned Python formatter:

```sh
python -m pip install ruff==0.12.12
npm run check
```

This checks formatting, lint, source and test types, shaders, unit/integration tests,
builds, and the production distribution in an isolated consumer.

Browser GPU tests and generated Blender fixtures have a [separate guide](tests/browser/README.md).

## Blender extension

The [Blender extension](integrations/blender/README.md) exports scenes and reusable entities into the engine. Its guide covers installation and basic usage.

## License and attribution

The engine, supporting project code, generated engine textures and logo are licensed under the [MIT License](LICENSE).

The Blender extension retains its [GPL-3.0-or-later license](integrations/blender/luz_exporter/LICENSE).

The engine textures are generated reproducibly by [repository tooling](tooling/textures/README.md).
Run `npm run validate:textures` to verify their contents.
