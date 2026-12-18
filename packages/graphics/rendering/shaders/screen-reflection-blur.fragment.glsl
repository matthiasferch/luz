uniform highp sampler2D depthTexture;
uniform highp sampler2D reflectionTexture;
uniform sampler2D surfaceTexture;
uniform sampler2D responseTexture;
uniform float maximumRoughness;
uniform float reflectionBlur;
uniform vec2 direction;

out vec4 outColor;

void main() {
  ivec2 size = textureSize(reflectionTexture, 0);
  vec2 fullSize = vec2(textureSize(depthTexture, 0));
  vec2 scale = fullSize / vec2(size);
  ivec2 center = ivec2(gl_FragCoord.xy * scale);
  float depth = texelFetch(depthTexture, center, 0).r;
  vec4 surface = texelFetch(surfaceTexture, center, 0);

  outColor = vec4(0.0);

  if (depth >= 1.0 || surface.a >= maximumRoughness || texelFetch(responseTexture, center, 0).a == 0.0) {
    return;
  }

  vec2 uv = (vec2(center) + 0.5) / fullSize;
  vec3 position = reconstructPosition(camera.reconstructionMatrix, uv, depth).xyz;
  vec3 normal = normalize(surface.xyz * 2.0 - 1.0);
  float tolerance = max(0.005, 0.003 * reconstructDepth(depth, camera.clipPlanes));

  // Scale in viewport heights so the blur looks consistent across trace resolutions.
  float sigma = max(0.01, reflectionBlur * float(size.y) * (0.017 + 0.022 * surface.a));
  float stride = max(1.0, 2.5 * sigma / 12.0);
  int radius = min(12, int(ceil(2.5 * sigma)));
  vec4 sum = texelFetch(reflectionTexture, ivec2(gl_FragCoord.xy), 0);
  float weightSum = 1.0;

  for (int i = -radius; i <= radius; ++i) {
    if (i == 0) {
      continue;
    }

    float offset = round(float(i) * stride);
    ivec2 pixel = ivec2(gl_FragCoord.xy) + ivec2(direction * offset);

    if (any(lessThan(pixel, ivec2(0))) || any(greaterThanEqual(pixel, size))) {
      continue;
    }

    ivec2 guide = ivec2((vec2(pixel) + 0.5) * scale);
    float sampleDepth = texelFetch(depthTexture, guide, 0).r;
    vec4 neighbor = texelFetch(surfaceTexture, guide, 0);

    if (sampleDepth >= 1.0 || neighbor.a >= maximumRoughness) {
      continue;
    }

    // Measure separation from the receiving plane so sloping floors stay smooth at grazing angles.
    vec2 sampleUV = (vec2(guide) + 0.5) / fullSize;
    vec3 samplePosition = reconstructPosition(camera.reconstructionMatrix, sampleUV, sampleDepth).xyz;
    vec3 sampleNormal = normalize(neighbor.xyz * 2.0 - 1.0);
    float separation = abs(dot(samplePosition - position, normal)) / tolerance;
    float distanceInSigmas = offset / sigma;
    float weight =
      exp(-0.5 * distanceInSigmas * distanceInSigmas - separation - 8.0 * abs(surface.a - neighbor.a)) *
      smoothstep(0.85, 0.99, dot(normal, sampleNormal));

    sum += texelFetch(reflectionTexture, pixel, 0) * weight;
    weightSum += weight;
  }

  outColor = sum / weightSum;
}
