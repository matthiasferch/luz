import { expect } from 'chai'
import type { Entity } from '@luz/core'
import { Camera } from '@luz/core'
import { Vector3 } from '@luz/math'
import type { Body } from '@luz/physics'
import { Scene } from '@luz/scene'

const assertCentered = (camera: Camera, target: Entity): void => {
  const viewPosition = camera.viewMatrix.transformVector3(target.worldTranslation)

  expect(viewPosition.x).to.be.closeTo(0, 1e-5)
  expect(viewPosition.y).to.be.closeTo(0, 1e-5)
  expect(viewPosition.z).to.be.lessThan(0)
}

describe('Camera tracking', () => {
  it('keeps a thrown rigid body centered after physics, on reset and in paused previews', async () => {
    const scene = await Scene.deserialize({
      entities: {
        Rig: {
          translation: [2, 1, 3],
          children: { Camera: { components: { Lens: { type: 'camera', trackTargetPath: '2/Ball~1A~0' } } } }
        },
        'Ball/A~': { components: { Body: { type: 'body', motionType: 'dynamic', volume: { type: 'sphere' } } } }
      }
    })
    const { camera, entity } = scene.selectCamera()
    const ball = scene.entities['Ball/A~']
    const body = ball.components.Body as Body
    const cameraPosition = entity.worldTranslation.clone()

    assertCentered(camera, ball)
    scene.update(0)
    body.applyImpulse(new Vector3([8, 2, -1]))

    for (let frame = 0; frame < 30; frame++) {
      scene.update(scene.fixedTimeStep)
      assertCentered(camera, ball)
    }

    expect(ball.translation.x).to.be.greaterThan(1)
    expect(entity.worldTranslation.equals(cameraPosition)).to.equal(true)
    scene.resetSimulation()
    assertCentered(camera, ball)
    ball.translation.set([2, 10, 3])
    scene.update(0, false)
    assertCentered(camera, ball)
    expect(camera.viewMatrix.transformVector3(new Vector3([2, 10, 2])).y).to.be.closeTo(1, 1e-5)
    ball.translation.copyFrom(cameraPosition)
    scene.previewAnimations([])
    expect(Array.from(camera.viewMatrix).every(Number.isFinite)).to.equal(true)
  })
  it('resolves each instance locally and falls back to the authored view when its target is absent', async () => {
    const rig = {
      children: {
        View: { components: { Lens: { type: 'camera', trackTargetPath: '1/Target' } } },
        Target: { translation: [3, 2, 1] }
      }
    }
    const scene = await Scene.deserialize({ entities: { Left: rig, Right: { ...rig, translation: [20, 0, 0] } } })
    const left = scene.entities.Left.children
    const right = scene.entities.Right.children
    const leftCamera = left.View.components.Lens as Camera
    const rightCamera = right.View.components.Lens as Camera

    left.Target.translation.x = -4

    scene.update(0, false)
    assertCentered(leftCamera, left.Target)
    assertCentered(rightCamera, right.Target)
    delete left.Target
    scene.update(0, false)

    const freeCamera = new Camera()

    freeCamera.update(left.View, 0)
    expect([...leftCamera.viewMatrix]).to.deep.equal([...freeCamera.viewMatrix])
    assertCentered(rightCamera, right.Target)
  })
})
