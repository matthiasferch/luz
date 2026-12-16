export interface MaterialOverrides {
  // Blend the graph's sampled colors and factors toward their overrides. Defaults to 1.
  blendWeight?: number
  emissionMultiplier?: number
  baseColor?: Float32Array
  emissionColor?: Float32Array
  roughness?: number
  metallic?: number
}
