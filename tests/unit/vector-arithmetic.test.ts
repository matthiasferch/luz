import { expect } from 'chai'
import { Vector2, Vector3, Vector4 } from '@luz/math'

interface VectorConstructor<Value> {
  new (values?: ArrayLike<number>): Value
  calculateSum(...vectors: Value[]): Value
  calculateDifference(...vectors: Value[]): Value
  calculateProduct(...vectors: Value[]): Value
  calculateDivision(...vectors: Value[]): Value
}

function testArithmetic<Value extends Float32Array>(Vector: VectorConstructor<Value>): void {
  const dimension = new Vector().length
  const firstVector = new Vector([24, -30, 12, 48].slice(0, dimension))
  const secondVector = new Vector([2, 3, -2, 4].slice(0, dimension))
  const thirdVector = new Vector([3, 2, 2, -3].slice(0, dimension))

  for (const [calculateResult, expectedComponents, identityComponent] of [
    [Vector.calculateSum, [29, -25, 12, 49], 0],
    [Vector.calculateDifference, [19, -35, 12, 47], 0],
    [Vector.calculateProduct, [144, -180, -48, -576], 1],
    [Vector.calculateDivision, [4, -5, -3, -4], 1]
  ] as const) {
    it(`${Vector.name}.${calculateResult.name} combines components from left to right without changing inputs`, () => {
      const inputs = [firstVector, secondVector, thirdVector]
      const snapshots = inputs.map((vector) => [...vector])

      expect([...calculateResult(...inputs)]).to.deep.equal(expectedComponents.slice(0, dimension))
      expect(inputs.map((vector) => [...vector])).to.deep.equal(snapshots)
      expect([...calculateResult(firstVector)]).to.deep.equal(snapshots[0])
      expect(calculateResult(firstVector).buffer).not.to.equal(firstVector.buffer)
      expect([...calculateResult()]).to.deep.equal(Array(dimension).fill(identityComponent))
    })
  }
}

describe('Variadic vector arithmetic', () => {
  testArithmetic(Vector2)
  testArithmetic(Vector3)
  testArithmetic(Vector4)
})
