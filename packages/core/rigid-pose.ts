import type { Quaternion, Vector3 } from 'tsm'

export interface RigidPose {
  translation: Vector3
  rotation: Quaternion
}
