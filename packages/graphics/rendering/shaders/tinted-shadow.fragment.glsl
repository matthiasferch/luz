out vec4 outColor;

in vec2 v_shadowCoordinates;
in vec3 v_objectPosition;
in float v_clipDistance;

void main() {
  if (v_clipDistance < 0.0) {
    discard;
  }

  MaterialContext materialContext = MaterialContext(
    v_shadowCoordinates,
    vec3(0.0),
    vec3(0.0),
    v_objectPosition,
    vec3(0.0, 0.0, 1.0),
    vec3(1.0, 0.0, 0.0),
    vec3(0.0, 1.0, 0.0)
  );
  MaterialSample materialSample = evaluateMaterial(materialContext);

  float opacity = clamp(materialSample.alpha, 0.0, 1.0);

  if (opacity <= 0.0 || isMaterialAlphaMasked && opacity < materialAlphaCutoff) {
    discard;
  }

  // Approximate a single sheet of absorbing glass. Depth testing keeps the closest sheet.
  vec3 tint = clamp(materialSample.baseColor, 0.001, 1.0);
  vec3 transmission = isMaterialAlphaBlended
    ? pow(tint, vec3(opacity)) * (1.0 - opacity)
    : mix(vec3(1.0), tint * clamp(materialSample.transmission, 0.0, 1.0), opacity);

  outColor = vec4(transmission, 1.0);
}
