import type { MaterialGraph } from './material-graph'
import type { AlphaMode, MaterialBlendMode } from './render-state'

export interface CharcoalStyle {
  type: 'charcoal'
  grainStrength: number
  hatchingStrength: number
  hatchingAngle: number
  contourWidth: number
  contourIrregularity: number
  smudgeStrength: number
  glowStrength?: number
  sparkleStrength?: number
}

export interface MaterialDefinition {
  stylization?: CharcoalStyle
  graph: MaterialGraph
  transmissionDepth?: number
  transmissionEdgeFade?: number
  alphaMode?: AlphaMode
  alphaCutoff?: number
  blendMode?: MaterialBlendMode
  isDoubleSided?: boolean
}
