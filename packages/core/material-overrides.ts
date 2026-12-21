export interface MaterialOverrides {
  // Blend the graph's sampled colors and factors toward their overrides. Defaults to 1.
  blendWeight?: number
  /** Linear radiance and UV width, with a separate V coordinate for the sweep. */
  emissionSweep?: Float32Array
  sweepCenter?: number
  emissionMultiplier?: number
  baseColor?: Float32Array
  emissionColor?: Float32Array
  roughness?: number
  metallic?: number
}
