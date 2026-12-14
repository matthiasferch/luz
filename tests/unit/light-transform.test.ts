import { expect } from 'chai'
import { Light, Transform } from '@luz/core'
import { Quaternion, Vector3 } from '@luz/math'

const captureLight = (light: Light) => ({
  translation: Array.from(light.translation),
  direction: Array.from(light.direction),
  textureMatrix: Array.from(light.textureMatrix),
  minimum: Array.from(light.boundingBox!.minimum),
  maximum: Array.from(light.boundingBox!.maximum),
  cameras: light.shadowCameras.map((camera) => ({
    view: Array.from(camera.viewMatrix),
    projection: Array.from(camera.projectionMatrix),
    reconstruction: Array.from(camera.reconstructionMatrix),
    vertices: camera.frustum.calculateVertices().map((vertex) => Array.from(vertex))
  }))
})

describe('Light transform refresh', () => {
  for (const lightType of ['spot', 'directional', 'point'] as const) {
    it(`refreshes and restores ${lightType} shadows without lifecycle updates`, () => {
      const light = new Light()
      const parent = new Transform({
        translation: new Vector3([2, 3, 4]),
        rotation: Quaternion.setFromEulerAngles(0.2, -0.4, 0.1)
      })
      const transform = new Transform({ translation: new Vector3([1, 2, 3]) })

      light.lightType = lightType
      transform.parent = parent

      transform.refreshWorldTransform()

      for (const camera of light.shadowCameras) {
        camera.update = () => {
          throw new Error('Transform refresh must not call camera.update')
        }
      }

      light.applyTransform(transform)

      const restingState = captureLight(light)
      const definition = light.serialize()

      light.applyTransform(transform)
      expect(captureLight(light)).to.deep.equal(restingState)

      parent.translation.y += 0.08

      transform.refreshWorldTransform()
      light.applyTransform(transform)

      const liftedState = captureLight(light)

      expect(light.translation.y).to.be.closeTo(restingState.translation[1] + 0.08, 1e-5)
      expect(liftedState.cameras).not.to.deep.equal(restingState.cameras)
      expect(liftedState.minimum[1]).to.be.closeTo(restingState.minimum[1] + 0.08, 1e-4)
      expect(liftedState.maximum[1]).to.be.closeTo(restingState.maximum[1] + 0.08, 1e-4)
      expect(light.serialize()).to.deep.equal(definition)
      light.update(transform, 1 / 60)
      expect(captureLight(light)).to.deep.equal(liftedState)

      parent.translation.y = 3

      transform.refreshWorldTransform()
      light.applyTransform(transform)
      expect(captureLight(light)).to.deep.equal(restingState)
    })
  }
})
