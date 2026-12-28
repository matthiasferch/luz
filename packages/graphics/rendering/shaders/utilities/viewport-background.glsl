uniform sampler2D viewportBackgroundTexture;
uniform vec2 viewportBackgroundScale;
uniform float viewportBackgroundIntensity;

bool hasViewportBackground() {
  return viewportBackgroundScale.x > 0.0;
}

vec3 sampleViewportBackground(vec2 coordinates) {
  vec2 uv = (vec2(coordinates.x, 1.0 - coordinates.y) - 0.5) * viewportBackgroundScale + 0.5;

  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) {
    return vec3(0.0);
  }

  vec2 edge = 0.5 / vec2(textureSize(viewportBackgroundTexture, 0));
  vec3 color = textureLod(viewportBackgroundTexture, clamp(uv, edge, 1.0 - edge), 0.0).rgb;

  return pow(color, vec3(2.2)) * viewportBackgroundIntensity;
}
