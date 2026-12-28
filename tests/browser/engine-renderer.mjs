import {
  WebGL2RenderBackend,
  ModelManager,
  SceneRenderer,
  DebugRenderer,
  Scene,
  Entity,
  Model,
  Camera,
  Light,
  createDebugSettings,
  createDefaultMaterialGraph,
  Quaternion,
  Vector3,
  AnimationLoop,
  decodeImage
} from 'luz'

const results = document.querySelector('#results')
const assertCondition = (isValid, message) => {
  if (!isValid) {
    throw new Error(message)
  }
}

const verifyBuiltinImages = (images) => {
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2')
  const texture = gl.createTexture()
  const framebuffer = gl.createFramebuffer()

  try {
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    assertCondition(images.length === 2, 'Both built-in images decode')

    for (const image of images) {
      const pixels = new Uint8Array(image.width * image.height * 4)

      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
      assertCondition(gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE, 'Generated PNG uploads')
      gl.readPixels(0, 0, image.width, image.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)

      if (image.width === 256) {
        const smoothFacingOffset = (256 - 1) * 4
        const roughFacingOffset = (256 * 256 - 1) * 4

        assertCondition(
          pixels[smoothFacingOffset] >= 253 && pixels[smoothFacingOffset + 1] <= 1,
          'Smooth facing BRDF is linear'
        )
        assertCondition(pixels[0] <= 5 && pixels[1] >= 250, 'Smooth grazing BRDF has the correct Fresnel channels')
        assertCondition(
          Math.abs(pixels[roughFacingOffset] - 78) <= 2,
          'Rough BRDF has the correct vertical axis and linear encoding'
        )
      } else {
        const histogram = new Uint32Array(256)

        assertCondition(image.width === 512 && image.height === 512, 'Noise preserves the shader sampling period')

        for (let index = 0; index < pixels.length; index += 4) {
          ++histogram[pixels[index]]

          assertCondition(
            pixels[index] === pixels[index + 1] && pixels[index] === pixels[index + 2] && pixels[index + 3] === 255,
            'Noise decodes as opaque grayscale'
          )
        }

        assertCondition(
          histogram.every((count) => count === 1024),
          'Browser decoding preserves uniform noise values'
        )
      }

      assertCondition(gl.getError() === gl.NO_ERROR, 'Generated texture readback has no GPU errors')
    }
  } finally {
    gl.deleteFramebuffer(framebuffer)
    gl.deleteTexture(texture)
  }
}

try {
  assertCondition(!('luz' in window), 'ES module runs without a global engine namespace')

  const canvas = document.querySelector('#canvas')
  const gl = canvas.getContext('webgl2', { antialias: false })
  const drawElements = gl.drawElements.bind(gl)

  gl.drawElements = (...parameters) => {
    if (gl.isEnabled(gl.BLEND) && gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) {
      const componentSize = gl.getFramebufferAttachmentParameter(
        gl.DRAW_FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.FRAMEBUFFER_ATTACHMENT_RED_SIZE
      )

      assertCondition(componentSize <= 16, 'Blended scene targets do not require EXT_float_blend')
    }

    drawElements(...parameters)
  }

  const backend = new WebGL2RenderBackend(gl)
  const resources = new ModelManager(backend, {
    resolveSurface: async () => {
      throw new Error('Unexpected model image request')
    }
  })
  const scene = new Scene()
  const entity = new Entity()
  const view = new Entity()
  const camera = new Camera()
  const lightEntity = new Entity()
  const light = new Light()
  const graph = createDefaultMaterialGraph()

  graph.outputs.emissionColor = { value: [0.08, 0, 0, 1] }

  const model = await Model.deserialize({
    type: 'model',
    materials: { rim: { graph } },
    meshes: {
      triangle: {
        material: 'rim',
        topology: 'triangles',
        vertices: [-1, -1, -3, 0, 0, 1, 0, 0, 1, -1, -3, 0, 0, 1, 1, 0, 0, 1, -3, 0, 0, 1, 0.5, 1]
      }
    }
  })

  view.rotation.copyFrom(Quaternion.setFromAxisAngle(Vector3.createRight(), Math.PI / 2))
  lightEntity.rotation.copyFrom(view.rotation)

  light.lightType = 'directional'
  light.intensity = 3
  lightEntity.components.light = light
  entity.components.model = model
  view.components.camera = camera
  scene.entities.surface = entity
  scene.entities.view = view
  scene.entities.light = lightEntity
  camera.aspect = 1

  scene.update(0)

  await resources.prepareScene(scene)

  const fetchSource = window.fetch.bind(window)
  const requests = []

  window.fetch = (source, options) => {
    requests.push(String(source))
    assertCondition(String(source).startsWith('data:'), `Unexpected built-in request: ${source}`)

    return fetchSource(source, options)
  }

  const builtinImages = []
  const renderer = await SceneRenderer.create({
    backend,
    models: resources.compiler,
    decodeImage: async (blob, signal) => {
      const image = await decodeImage(blob, signal)

      builtinImages.push(image)

      return image
    }
  })

  verifyBuiltinImages(builtinImages)

  const debug = new DebugRenderer(backend)
  const target = { width: 64, height: 64 }
  const projection = Array.from(camera.projectionMatrix)
  const settings = createDebugSettings()
  const unlitPixels = new Uint8Array(64 * 64 * 4)
  const litPixels = new Uint8Array(unlitPixels.length)

  renderer.setAntialiasingMode('fxaa')
  renderer.setEnvironmentSetting('ambientBrightness', 0)
  renderer.setRenderingSetting('shadows', 'isEnabled', false)

  light.intensity = 0

  scene.update(0)

  const readEmission = (time = 0) => {
    renderer.render(scene, { camera, target, time })
    gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, unlitPixels)

    return unlitPixels[(32 * 64 + 32) * 4]
  }

  // Keep the glow of nearby bright texels out of the UV isolation check.
  renderer.setRenderingSetting('bloom', 'isEnabled', false)

  const idleEmission = readEmission()
  const lamp = new Entity()
  const pointLight = new Light()

  lamp.translation.z = -2
  pointLight.lightType = 'point'
  pointLight.range = 0.45
  pointLight.intensity = 0
  lamp.components.light = pointLight
  scene.entities.lamp = lamp

  scene.update(0)
  assertCondition(Math.abs(readEmission() - idleEmission) <= 1, 'An idle point light leaves emission unchanged')

  pointLight.intensity = 3

  scene.update(0)
  assertCondition(
    Math.abs(readEmission() - idleEmission) <= 1,
    'An emissive surface inside the light scissor but outside its range stays unchanged'
  )

  delete scene.entities.lamp

  light.isVisible = false

  scene.update(0)
  assertCondition(Math.abs(readEmission() - idleEmission) <= 1, 'Emission is independent of directional lights')

  light.isVisible = true

  const plume = new Entity()
  const plumeDocument = structuredClone(model.serialize())
  const plumeMaterial = plumeDocument.materials.rim

  plumeMaterial.alphaMode = 'blend'
  plumeMaterial.graph.outputs.alpha = { value: 0.4 }
  plumeMaterial.graph.outputs.emissionColor = { value: [0, 0.2, 0, 1] }
  plume.translation.z = 0.25
  plume.components.model = await Model.deserialize(plumeDocument)
  scene.entities.plume = plume

  scene.update(0)

  await resources.prepareScene(scene)

  const coveredEmission = readEmission()
  const greenChannel = (32 * 64 + 32) * 4 + 1
  const plumeEmission = unlitPixels[greenChannel]

  assertCondition(coveredEmission < idleEmission && plumeEmission > 0, 'The translucent plume covers the surface')

  scene.entities.lamp = lamp

  scene.update(0)
  assertCondition(
    Math.abs(readEmission() - coveredEmission) <= 1 && Math.abs(unlitPixels[greenChannel] - plumeEmission) <= 1,
    'Additional lights outside range preserve transparent opacity and emission'
  )

  pointLight.range = 2

  scene.update(0)
  assertCondition(readEmission() > coveredEmission + 10, 'A nearby light still illuminates the plume and surface')

  delete scene.entities.lamp
  delete scene.entities.plume

  scene.update(0)

  const makeCharcoal = async (contourWidth, smudgeStrength = 0, glowStrength = 0, sparkleStrength = 0) => {
    const document = model.serialize()
    const material = document.materials.rim

    material.graph = createDefaultMaterialGraph()
    material.graph.outputs.baseColor = { value: [0.03, 0.03, 0.04, 1] }
    material.stylization = {
      type: 'charcoal',
      grainStrength: 0.35,
      hatchingStrength: 0.65,
      hatchingAngle: 55,
      contourWidth,
      contourIrregularity: 0.6,
      smudgeStrength,
      glowStrength,
      sparkleStrength
    }

    return Model.deserialize(document)
  }
  const drawing = new Entity()
  const plain = await makeCharcoal(0)
  const outlined = await makeCharcoal(1.6)
  const smudged = await makeCharcoal(1.6, 0.82)
  const luminous = await makeCharcoal(1.6, 0.82, 0.28)
  const sparkling = await makeCharcoal(1.6, 0.82, 0.28, 0.44)

  scene.entities.drawing = drawing
  drawing.components.plain = plain
  drawing.components.outlined = outlined
  drawing.components.smudged = smudged
  drawing.components.luminous = luminous
  drawing.components.sparkling = sparkling
  drawing.scale.x = drawing.scale.y = 0.54
  drawing.translation.z = 0.4

  model.materialOverrides.set('rim', { emissionMultiplier: 12 })
  scene.update(0)

  await resources.prepareScene(scene)
  renderer.setAntialiasingMode('off')

  const captureDrawing = (drawingModel, time = 0) => {
    for (const component of [plain, outlined, smudged, luminous, sparkling]) {
      component.isVisible = component === drawingModel
    }

    scene.update(0)
    readEmission(time)
    assertCondition(gl.getError() === gl.NO_ERROR, 'Charcoal rendering is valid')

    return unlitPixels.slice()
  }
  const pigment = captureDrawing(plain)
  const ink = captureDrawing(outlined)
  const dust = captureDrawing(smudged)

  assertCondition(
    dust.some((value, index) => index % 4 === 0 && (index / 4) % 64 < 32 && ink[index] > value + 20),
    'A small figure leaves a visible smudge on the trailing side'
  )
  assertCondition(
    ink.some((value, index) => index % 4 === 0 && pigment[index] > value + 20),
    'Visible strokes darken the backing'
  )

  const glow = captureDrawing(luminous)
  const flecks = captureDrawing(sparkling)

  assertCondition(
    glow.some((value, index) => index % 4 === 2 && value > dust[index] + 12),
    'A visible silhouette glows with bloom off'
  )

  const laterGlow = captureDrawing(luminous, 1.6)
  const laterFlecks = captureDrawing(sparkling, 1.6)

  assertCondition(
    glow.every((value, index) => value === laterGlow[index]),
    'The halo stays steady'
  )
  assertCondition(
    flecks.some((value, index) => index % 4 === 2 && Math.abs(value - laterFlecks[index]) > 8),
    'The silver flecks pulse with the frame time'
  )

  drawing.translation.z = -0.4

  const occluded = captureDrawing(sparkling)

  sparkling.isVisible = false

  readEmission()
  assertCondition(
    occluded.every((value, index) => value === unlitPixels[index]),
    'Hidden charcoal casts no outline, halo or sparkles'
  )

  delete scene.entities.drawing
  model.materialOverrides.delete('rim')
  renderer.setAntialiasingMode('fxaa')
  scene.update(0)
  readEmission()

  const landing = new Entity()
  const rearModel = await Model.deserialize(model.serialize())

  rearModel.materialOverrides.set('rim', { emissionMultiplier: 4 })

  landing.components.model = rearModel
  landing.translation.z = -1
  scene.entities.landing = landing
  camera.orthographicHeight = 4

  await resources.prepareScene(scene)
  scene.update(0)
  assertCondition(Math.abs(readEmission() - idleEmission) <= 2, 'The front mesh covers the landing')

  model.revealMask = { camera, depthOffset: 1.1 }

  assertCondition(readEmission() > idleEmission + 10, 'The landing remains visible under the overlapping mesh')

  rearModel.isVisible = false

  assertCondition(Math.abs(readEmission() - idleEmission) <= 2, 'The reveal leaves uncovered pixels intact')

  rearModel.isVisible = true
  model.revealMask = undefined

  assertCondition(Math.abs(readEmission() - idleEmission) <= 2, 'Clearing the reveal restores the front mesh')

  delete scene.entities.landing

  camera.orthographicHeight = 0

  scene.update(0)
  model.materialOverrides.set('rim', {
    blendWeight: 0.5,
    emissionSweep: new Float32Array([2, 2, 2, 0.08]),
    sweepCenter: 0.5
  })
  assertCondition(readEmission() > idleEmission + 25, 'A sweep illuminates the center of the UV band')

  model.materialOverrides.get('rim').sweepCenter = 0.05

  assertCondition(Math.abs(readEmission() - idleEmission) <= 2, 'The band leaves other UVs unchanged')
  model.materialOverrides.delete('rim')

  scene.atmosphere = { heightFog: { height: 5, depth: 1, opacity: 1, backgroundDistance: 12, color: [0, 0, 1] } }

  assertCondition(
    readEmission() < idleEmission - 10 && unlitPixels[(32 * 64 + 32) * 4 + 2] > 100,
    'Height fog covers geometry below the authored level'
  )

  scene.atmosphere.heightFog.height = 0
  scene.atmosphere.heightFog.depth = 4

  readEmission()

  const fogPixels = unlitPixels.slice()
  const readFogBlue = (x, y) => fogPixels[(y * 64 + x) * 4 + 2]

  assertCondition(readFogBlue(4, 8) > readFogBlue(4, 54) + 50, 'Height fog fades toward the top of the sky')
  assertCondition(Math.abs(readFogBlue(4, 16) - readFogBlue(59, 16)) <= 1, 'Fog is uniform at equal sky heights')
  readEmission(30)
  assertCondition(
    fogPixels.every((value, index) => value === unlitPixels[index]),
    'Height fog stays still as frame time advances'
  )

  scene.atmosphere = {
    aurora: {
      color: [0.1, 0.5, 1],
      secondaryColor: [0.25, 0.1, 0.6],
      intensity: 1,
      speed: 1,
      elevation: 0,
      rotation: 0
    }
  }

  assertCondition(Math.abs(readEmission() - idleEmission) <= 1, 'A sky-only layer leaves foreground pixels unchanged')

  const firstSky = unlitPixels.slice()

  readEmission(7)
  assertCondition(
    firstSky.some((value, index) => Math.abs(value - unlitPixels[index]) > 15),
    'The aurora moves with frame time'
  )

  const startingRotation = view.rotation.clone()
  const viewportAnchor = { translation: [0, 0, 0], rotation: [0, 0, 0, 1] }

  model.isVisible = false
  scene.atmosphere.stardust = { color: [1, 1, 1], density: 0.8, speed: 1 }
  scene.atmosphere.heightFog = { height: -0.1, depth: 6, opacity: 0.9, backgroundDistance: 12, color: [0.2, 0.3, 1] }

  for (const height of [0, 21]) {
    camera.orthographicHeight = height

    view.rotation.copyFrom(startingRotation)

    view.translation.z = 0
    scene.atmosphere.viewportAnchor = viewportAnchor

    scene.update(0)
    readEmission(1)

    const anchoredSky = unlitPixels.slice()

    view.rotation.copyFrom(Quaternion.multiply(Quaternion.setFromAxisAngle(Vector3.createUp(), 1), startingRotation))

    view.translation.z = 3

    scene.update(0)
    readEmission(1)
    assertCondition(
      anchoredSky.every((value, index) => value === unlitPixels[index]),
      'The backdrop stays fixed during camera motion'
    )
    readEmission(9)
    assertCondition(
      anchoredSky.some((value, index) => Math.abs(value - unlitPixels[index]) > 10),
      'The anchored sky still animates'
    )
    delete scene.atmosphere.viewportAnchor
    readEmission(1)
    assertCondition(
      anchoredSky.some((value, index) => Math.abs(value - unlitPixels[index]) > 10),
      'Removing the anchor restores world-space sampling'
    )
  }

  view.rotation.copyFrom(startingRotation)

  view.translation.z = 0
  camera.orthographicHeight = 0
  scene.atmosphere = undefined

  const black = { kind: 'hdr', width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) }
  const sky = { kind: 'hdr', width: 1, height: 2, data: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]) }
  const background = { sky, irradiance: black, radiance: black, rotation: 0, projection: 'viewport', fit: 'stretch' }

  renderer.setEnvironment(background)
  scene.update(0)
  readEmission()

  const fixedSky = unlitPixels.slice()
  const top = (58 * 64 + 32) * 4
  const bottom = (5 * 64 + 32) * 4

  assertCondition(fixedSky[top] > 150 && fixedSky[bottom + 2] > 150, 'Viewport image shows its first row at the top')
  view.rotation.copyFrom(Quaternion.multiply(Quaternion.setFromAxisAngle(Vector3.createUp(), 1), startingRotation))
  scene.update(0)
  readEmission()
  assertCondition(
    fixedSky.every((value, index) => unlitPixels[index] === value),
    'Viewport image ignores camera rotation without an atmosphere anchor'
  )
  renderer.setEnvironment({ ...background, fit: 'contain' })
  readEmission()
  assertCondition(
    unlitPixels[bottom + 2] > 150 && unlitPixels[bottom + 2 - 28 * 4] < 3,
    'Contain adds black side margins'
  )
  renderer.setEnvironment({ ...background, intensity: 0 })
  assertCondition(readEmission() < 3 && unlitPixels[bottom + 2] < 3, 'Zero intensity hides the viewport image')
  renderer.setEnvironment(null)
  view.rotation.copyFrom(startingRotation)

  model.isVisible = true

  scene.update(0)
  assertCondition(Math.abs(readEmission() - idleEmission) <= 1, 'Clearing the atmosphere restores the unmodified frame')
  model.materialOverrides.set('rim', { emissionMultiplier: 4 })
  assertCondition(readEmission() > idleEmission + 10, 'The emission multiplier brightens the compiled material')
  model.materialOverrides.set('rim', { emissionColor: new Float32Array([0, 0.5, 0]), blendWeight: 0.5 })

  const partialRed = readEmission()
  const partialGreen = unlitPixels[(32 * 64 + 32) * 4 + 1]

  model.materialOverrides.set('rim', { emissionColor: new Float32Array([0, 0.5, 0]) })
  assertCondition(
    readEmission() < idleEmission - 10 && unlitPixels[(32 * 64 + 32) * 4 + 1] > idleEmission,
    'Emission color switches from red to green'
  )
  assertCondition(
    partialRed > unlitPixels[(32 * 64 + 32) * 4] &&
      partialRed < idleEmission &&
      partialGreen > 0 &&
      partialGreen < unlitPixels[(32 * 64 + 32) * 4 + 1],
    'Partial overrides blend the authored and active emission colors'
  )
  model.materialOverrides.set('rim', { emissionMultiplier: 0 })
  assertCondition(readEmission() < idleEmission - 10, 'Zero emission turns off the glow')
  model.materialOverrides.delete('rim')
  assertCondition(Math.abs(readEmission() - idleEmission) <= 1, 'Clearing the multiplier restores authored emission')
  renderer.setRenderingSetting('bloom', 'isEnabled', true)

  light.intensity = 3

  scene.update(0)
  renderer.render(scene, { camera, target, time: 0 })
  gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, litPixels)
  assertCondition(gl.getError() === gl.NO_ERROR, 'Direct lighting has no GPU errors')
  assertCondition(
    litPixels.some((value, index) => index % 4 !== 3 && value > unlitPixels[index] + 20),
    'Additive direct lighting brightens the scene'
  )
  model.materialOverrides.set('rim', {
    baseColor: new Float32Array([0, 0, 1]),
    emissionMultiplier: 0,
    roughness: 1,
    metallic: 0
  })

  const red = readEmission()

  assertCondition(unlitPixels[(32 * 64 + 32) * 4 + 2] > red + 10, 'The lit material responds to a blue base color')
  model.materialOverrides.delete('rim')
  renderer.setRenderingSetting('shadows', 'isEnabled', true)

  // An off-axis pane intersects the light ray to the center pixel, outside the camera ray.
  const pane = new Entity()
  const glass = createDefaultMaterialGraph()

  glass.outputs.baseColor = { value: [1, 0.05, 0.01, 1] }
  glass.outputs.alpha = { value: 0.5 }
  pane.components.model = await Model.deserialize({
    type: 'model',
    materials: { glass: { graph: glass, alphaMode: 'blend' } },
    meshes: {
      triangle: {
        material: 'glass',
        topology: 'triangles',
        vertices: [0.25, -0.5, -1.5, 0, 0, 1, 0, 0, 1.25, -0.5, -1.5, 0, 0, 1, 1, 0, 0.75, 0.5, -1.5, 0, 0, 1, 0.5, 1]
      }
    }
  })
  scene.entities.pane = pane
  lightEntity.translation.x = 1.5

  await resources.prepareScene(scene)

  const readCenter = () => {
    scene.update(0)
    renderer.render(scene, { camera, target, time: 0 })
    gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, litPixels)

    return Array.from(litPixels.slice(0, 3))
  }

  for (const type of ['spot', 'point']) {
    light.lightType = type

    renderer.setRenderingSetting('shadows', 'areTintedShadowsEnabled', false)

    const ordinary = readCenter()

    renderer.setRenderingSetting('shadows', 'areTintedShadowsEnabled', true)

    const tinted = readCenter()

    assertCondition(tinted[2] + 10 < ordinary[2] && tinted[0] > tinted[2] + 10, `Glass colors the ${type} shadow`)
    renderer.setRenderingSetting('shadows', 'isEnabled', false)
    assertCondition(Math.abs(readCenter()[2] - ordinary[2]) <= 2, 'Disabling shadows also disables tint')
    renderer.setRenderingSetting('shadows', 'isEnabled', true)
    assertCondition(Math.abs(readCenter()[2] - tinted[2]) <= 2, 'Enabling shadows restores tint')

    pane.components.model.isShadowCaster = false

    assertCondition(Math.abs(readCenter()[2] - ordinary[2]) <= 2, 'Disabled glass casts no tint')

    pane.components.model.isShadowCaster = true
    pane.translation.z = -3

    assertCondition(Math.abs(readCenter()[2] - ordinary[2]) <= 2, 'Glass behind the receiver has no effect')

    pane.translation.z = 0
  }

  delete scene.entities.pane

  light.intensity = 0

  const floor = new Entity()
  const metal = createDefaultMaterialGraph()

  metal.outputs.baseColor = { value: [0.7, 0.7, 0.7, 1] }
  metal.outputs.roughness = { value: 0.15 }
  metal.outputs.metallic = { value: 1 }
  floor.components.model = await Model.deserialize({
    type: 'model',
    materials: { metal: { graph: metal } },
    meshes: {
      deck: {
        material: 'metal',
        topology: 'triangles',
        vertices: [
          -3, -0.55, -1, 0, 1, 0, 0, 0, 3, -0.55, -1, 0, 1, 0, 1, 0, 3, -0.55, -5, 0, 1, 0, 1, 1, -3, -0.55, -5, 0, 1,
          0, 0, 1
        ],
        indices: [0, 1, 2, 0, 2, 3]
      }
    }
  })
  scene.entities.floor = floor

  scene.update(0)

  await resources.prepareScene(scene)
  renderer.setAntialiasingMode('off')
  renderer.setRenderingSetting('bloom', 'isEnabled', false)
  renderer.setEnvironmentSetting('specularStrength', 0)
  model.materialOverrides.set('rim', { emissionMultiplier: 20 })

  const readReflection = () => {
    renderer.render(scene, { camera, target, time: 0 })
    gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, litPixels)
    assertCondition(gl.getError() === gl.NO_ERROR, 'Screen reflections have no GPU errors')

    return litPixels.slice()
  }
  const baseline = readReflection()
  const countReflectedPixels = () =>
    readReflection().filter((value, index) => index % 4 === 0 && value > baseline[index] + 25).length

  for (const quality of ['low', 'medium', 'high']) {
    renderer.setRenderingSetting('screenReflections', 'quality', quality)
    renderer.setRenderingSetting('screenReflections', 'isEnabled', true)

    const count = countReflectedPixels()

    assertCondition(count > 12, `The metal floor reflects the red emitter at ${quality} quality (${count} pixels)`)
  }

  // A broad emitter can keep a saturated center even as its edges soften.
  const reflectionSharpness = () => {
    const pixels = readReflection()

    let differences = 0
    let energy = 0

    for (let index = 4; index < pixels.length; index += 4) {
      const signal = pixels[index] - baseline[index]
      const previous = pixels[index - 4] - baseline[index - 4]

      if (index % (64 * 4) !== 0) {
        differences += (signal - previous) ** 2
      }

      energy += signal ** 2
    }

    return differences / energy
  }

  renderer.setRenderingSetting('screenReflections', 'blur', 0)

  const sharp = reflectionSharpness()

  renderer.setRenderingSetting('screenReflections', 'blur', 1)

  const soft = reflectionSharpness()

  assertCondition(soft < sharp, `Blur reduces reflected edge contrast (${sharp} to ${soft})`)
  renderer.setRenderingSetting('screenReflections', 'blur', 0.55)
  renderer.setRenderingSetting('screenReflections', 'fadeDistance', 0.1)
  assertCondition(countReflectedPixels() === 0, 'Distant hits fade back to the environment')
  renderer.setRenderingSetting('screenReflections', 'fadeDistance', 4)
  renderer.setRenderingSetting('screenReflections', 'maximumRoughness', 0.05)
  assertCondition(countReflectedPixels() === 0, 'Roughness cutoff rejects the floor')
  renderer.setRenderingSetting('screenReflections', 'maximumRoughness', 0.6)
  renderer.setRenderingSetting('screenReflections', 'maximumDistance', 0.1)
  assertCondition(countReflectedPixels() === 0, 'Short rays cannot reach the emitter')
  renderer.setRenderingSetting('screenReflections', 'maximumDistance', 8)
  renderer.setRenderingSetting('screenReflections', 'isEnabled', false)
  assertCondition(countReflectedPixels() === 0, 'Disabling reflections restores the baseline')
  renderer.setEnvironmentSetting('specularStrength', 0.5)
  model.materialOverrides.delete('rim')
  delete scene.entities.floor
  light.intensity = 3
  lightEntity.translation.x = 0
  light.lightType = 'directional'

  renderer.setRenderingSetting('shadows', 'areTintedShadowsEnabled', false)
  scene.update(0)
  renderer.setAntialiasingMode('taa')

  settings.areModelBoundingBoxesVisible = true
  settings.areCameraFrustumsVisible = true

  renderer.setEnvironmentSetting('ambientBrightness', 0.5)
  renderer.setRenderingSetting('screenReflections', 'isEnabled', true)
  renderer.setRenderingSetting('ambientOcclusion', 'isEnabled', true)
  renderer.setRenderingSetting('bloom', 'isEnabled', true)
  renderer.setRenderingSetting('motionBlur', 'isEnabled', true)
  renderer.setRenderingSetting('depthOfField', 'isEnabled', true)

  camera.isDepthOfFieldEnabled = true

  let frame

  for (let index = 0; index < 3; index++) {
    scene.update(1 / 60)

    frame = renderer.render(scene, { camera, target, time: index / 60 })

    assertCondition(
      projection.every((value, component) => value === camera.projectionMatrix[component]),
      'Camera projection remains unjittered'
    )
    assertCondition(gl.getError() === gl.NO_ERROR, `Scene frame ${index} has no GPU errors`)
  }

  const pixels = new Uint8Array(64 * 64 * 4)

  gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  assertCondition(
    pixels.some((value, index) => index % 4 !== 3 && value > 10),
    'Synthetic scene produces visible color'
  )

  for (const mode of ['visible', 'occluded', 'always']) {
    settings.overlayDepthMode = mode

    debug.render(scene, camera, settings, frame, 2)
    assertCondition(gl.getError() === gl.NO_ERROR, `Debug depth mode ${mode} has no GPU errors`)
  }

  const diagnosticPixels = new Uint8Array(pixels.length)

  gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, diagnosticPixels)
  assertCondition(
    pixels.some((value, index) => value !== diagnosticPixels[index]),
    'GPU diagnostics change the image'
  )

  const previousDepth = frame.depthTexture

  canvas.width = target.width = 80
  camera.aspect = 80 / 64

  scene.update(0)
  renderer.setAntialiasingMode('fxaa')
  renderer.setRenderingSetting('motionBlur', 'isEnabled', false)
  renderer.setRenderingSetting('ambientOcclusion', 'isEnabled', false)
  renderer.setRenderingSetting('bloom', 'isEnabled', false)

  model.isVisible = false
  frame = renderer.render(scene, { camera, target, time: 1 })

  assertCondition(
    frame.depthTexture !== previousDepth && frame.depthTexture.width === 80,
    'Resize replaces internal depth'
  )

  model.isVisible = true
  entity.scale.x = -1

  scene.update(0)
  renderer.invalidateHistory()
  renderer.render(scene, { camera, target, time: 0 })
  assertCondition(gl.getError() === gl.NO_ERROR, 'Resize, visibility, mirrored transforms and history reset succeed')

  const loop = new AnimationLoop((time, elapsedTime) => {
    scene.update(elapsedTime)
    renderer.render(scene, { camera, target, time })
  })

  loop.start()
  assertCondition(loop.isRunning, 'Browser loop schedules a native animation frame')
  loop.stop()
  assertCondition(!loop.isRunning, 'Browser loop cancels its scheduled frame')
  debug.destroy()
  debug.destroy()
  renderer.destroy()
  renderer.destroy()
  assertCondition(gl.isTexture(backend.defaultTexture), 'Renderer preserves caller-owned backend')
  assertCondition(resources.compiler.requireCompiledModel(model), 'Renderer preserves caller-owned models')
  assertCondition(requests.length === 2, 'Only bundled lookup images are decoded')
  resources.destroy()
  backend.destroy()

  results.dataset.status = 'passed'
  results.textContent = 'Engine-only scene, effects, debug, resizing and lifetime checks passed'
} catch (error) {
  results.dataset.status = 'failed'
  results.textContent = error.stack ?? String(error)
}
