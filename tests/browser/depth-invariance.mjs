import {
  WebGL2RenderBackend,
  Model,
  Transform,
  Matrix4,
  Quaternion,
  Vector3,
  defaultMaterialGraphSource
} from '/engine.mjs'

const results = document.querySelector('#results')
const assertCondition = (isValid, message) => {
  if (!isValid) {
    throw new Error(message)
  }
}

try {
  const canvas = document.querySelector('#canvas')
  const gl = canvas.getContext('webgl2', { antialias: false })

  assertCondition(gl, 'WebGL2 is required')

  const backend = new WebGL2RenderBackend(gl)
  const readShader = async (name) => {
    const response = await fetch(`/graphics/rendering/shaders/${name}`)

    assertCondition(response.ok, `Missing shader: ${name}`)

    return response.text()
  }
  const headers = await Promise.all(
    ['common/definitions.glsl', 'common/attributes.glsl', 'common/uniforms.glsl'].map(readShader)
  )
  const programs = {}
  const fragmentHeaders = [
    ...headers,
    ...(await Promise.all(
      [
        'utilities/reconstruct-depth.glsl',
        'effects/physically-based-rendering.glsl',
        'effects/gamma-correction.glsl',
        'effects/tone-mapping.glsl',
        'effects/shadow-mapping.glsl'
      ].map(readShader)
    )),
    defaultMaterialGraphSource
  ]
  const passes = {
    depth: ['depth', 'depth'],
    ambient: ['scene', 'ambient'],
    lighting: ['scene', 'physically-based-lighting'],
    'motion-vectors': ['motion-vectors', 'motion-vectors']
  }

  for (const [name, [vertexName, fragmentName]] of Object.entries(passes)) {
    const vertex = backend.shaders.create('vertex', await readShader(`${vertexName}.vertex.glsl`), headers)
    const fragment = backend.shaders.create(
      'fragment',
      await readShader(`${fragmentName}.fragment.glsl`),
      fragmentHeaders
    )

    assertCondition(vertex && fragment, `${name} shaders compile`)

    programs[name] = backend.programs.create(vertex, fragment)

    assertCondition(programs[name], `${name} program links`)
    backend.shaders.destroy(vertex)
    backend.shaders.destroy(fragment)
  }

  const identity = Array.from(Matrix4.createIdentity())
  const vertices = [
    -1.3, -1.1, -0.3, 0, 0, 1, 0, 0, 1.2, -1.1, 0.2, 0, 0, 1, 1, 0, -1.3, 1.4, -0.3, 0, 0, 1, 0, 1, -1.3, 1.4, -0.3, 0,
    0, 1, 0, 1, 1.2, -1.1, 0.2, 0, 0, 1, 1, 0, 1.2, 1.4, 0.2, 0, 0, 1, 1, 1
  ]
  const width = canvas.width
  const height = canvas.height
  const framebuffer = gl.createFramebuffer()
  const colorTexture = backend.textures.create({ width, height })
  const depthTexture = backend.textures.create({ width, height, format: 'depth', precision: 32 })

  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTexture, 0)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTexture, 0)
  assertCondition(gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE, 'Complete framebuffer')
  gl.viewport(0, 0, width, height)
  gl.disable(gl.CULL_FACE)
  gl.enable(gl.DEPTH_TEST)

  const projection = Matrix4.createPerspective(57.3, width / height, 0.13, 2000)
  const view = new Matrix4([0.9950042, 0, 0.0998334, 0, 0, 1, 0, 0, -0.0998334, 0, 0.9950042, 0, 0.17, -0.23, -0.31, 1])
  const viewProjection = Matrix4.multiply(projection, view)
  const reference = new Uint8Array(width * height * 4)
  const actual = new Uint8Array(reference.length)
  const messages = []

  for (const isAnimated of [false, true]) {
    const model = await Model.deserialize({
      type: 'model',
      ...(isAnimated ? { armatures: { Rig: { bones: [{ name: 'Bone', bindMatrix: identity }] } } } : {}),
      meshes: {
        Surface: {
          topology: 'triangles',
          vertices,
          ...(isAnimated
            ? {
                weights: Array.from({ length: 6 }, (_, vertex) => ({
                  vertex,
                  indices: [0, 0, 0, 0],
                  weights: [1, 0, 0, 0]
                }))
              }
            : {})
        }
      }
    })
    const primitive = backend.primitives.create(model.meshes.Surface, backend.defaultMaterial)
    const renderModel = { source: model, materials: {}, primitives: { Surface: primitive } }

    if (isAnimated) {
      model.boneMatrices[0] = 0.91327
      model.boneMatrices[2] = 0.13719
      model.boneMatrices[12] = 0.17321
    }

    for (const distance of [3.173, 19.713, 153.217]) {
      for (const scaleSign of [1, -1]) {
        const scale = distance / 4
        const transform = new Transform({
          translation: new Vector3([0.137 * scale, -0.219 * scale, -distance]),
          rotation: Quaternion.setFromAxisAngle(new Vector3([0.3, 0.7, 0.2]).normalize(), 0.371),
          scale: new Vector3([scaleSign * scale, scale * 0.913, scale * 1.173])
        })

        transform.update(0)

        const drawSurface = (name) => {
          const program = programs[name]

          backend.programs.bind(program)
          backend.bindUniforms(program, {
            camera: { viewMatrix: view, projectionMatrix: projection, clipPlanes: [0.13, 2000] },
            ambientBrightness: 1,
            temporalSurfaceId: 1,
            currentViewProjectionMatrix: viewProjection,
            previousViewProjectionMatrix: viewProjection,
            previousModelMatrix: transform.modelMatrix
          })
          backend.render(renderModel, program, transform, { previousBoneMatrices: model.boneMatrices })
        }

        for (const pass of ['ambient', 'lighting', 'motion-vectors']) {
          gl.colorMask(true, true, true, true)
          gl.depthMask(true)
          gl.clearColor(0, 0, 0, 0)
          gl.clearDepth(1)
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
          gl.depthFunc(gl.ALWAYS)
          drawSurface(pass)
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, reference)
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
          gl.colorMask(false, false, false, false)
          drawSurface('depth')
          gl.colorMask(true, true, true, true)
          gl.depthMask(false)
          gl.depthFunc(gl.EQUAL)
          drawSurface(pass)
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, actual)

          const coveredPixelCount = reference.filter((value, index) => index % 4 === 3 && value !== 0).length
          const missingPixelCount = reference.filter(
            (value, index) => index % 4 === 3 && value !== actual[index]
          ).length
          const label = `${pass}, animated=${isAnimated}, distance=${distance}, scale=${scaleSign}`

          assertCondition(gl.getError() === gl.NO_ERROR, `${label}: no WebGL errors`)
          assertCondition(coveredPixelCount > 1000, `${label}: nonempty reference coverage`)
          assertCondition(
            missingPixelCount === 0,
            `${label}: ${missingPixelCount}/${coveredPixelCount} pixels failed depth equality`
          )
          messages.push(`PASS ${label}: all ${coveredPixelCount} pixels match prepass depth`)
        }
      }
    }

    backend.primitives.destroy(primitive)
  }

  results.textContent = messages.join('\n')
  results.dataset.status = 'passed'
} catch (error) {
  results.textContent = error.stack ?? String(error)
  results.dataset.status = 'failed'
}
