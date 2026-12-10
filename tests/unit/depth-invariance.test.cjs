require('ts-node').register({ compilerOptions: { module: 'CommonJS' } })

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { shaderSources, pipelineDefinitions } = require('../../packages/graphics/rendering/shader-catalog.ts')

it('requires invariant vertex positions for every pass sharing the geometry depth buffer', () => {
  const depthVertex = pipelineDefinitions['depth.pipeline.json'].vertexShader
  const vertexPaths = new Set([depthVertex])

  for (const pipeline of Object.values(pipelineDefinitions)) {
    if (pipeline.depthTest === 'equal' || pipeline.depthTest === 'lessEqual') {
      vertexPaths.add(pipeline.vertexShader)
    }
  }

  for (const vertexPath of vertexPaths) {
    if (vertexPath.endsWith('/sky.vertex.glsl')) {
      continue
    }

    assert.match(shaderSources[vertexPath], /#pragma\s+STDGL\s+invariant\(all\)/, vertexPath)
  }
})
