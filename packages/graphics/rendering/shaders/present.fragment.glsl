uniform sampler2D baseTexture;
uniform sampler2D depthTexture;
uniform bool isSkyDitheringEnabled;
uniform bool isToneMappingEnabled;
uniform bool isGammaCorrectionEnabled;

out vec4 fragmentColor;

void main() {
  vec2 resolution = vec2(textureSize(baseTexture, 0));
  vec2 textureCoordinates = gl_FragCoord.xy / resolution;
  vec3 color = texture(baseTexture, textureCoordinates).rgb;

  if (isToneMappingEnabled) {
    color = applyToneMapping(max(color, vec3(0.0)));
  }

  if (isGammaCorrectionEnabled) {
    color = calculateGammaCorrection(max(color, vec3(0.0)));
  }

  if (isSkyDitheringEnabled && texture(depthTexture, textureCoordinates).r >= 1.0 - 1e-6) {
    // Stable interleaved gradient noise spans one display code after gamma.
    // Use the same offset for all channels to avoid colored speckles.
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));

    color += (noise - 0.5) / 255.0;
  }

  fragmentColor = vec4(color, 1.0);
}
