uniform highp sampler2D depthTexture;
uniform highp sampler2D reflectionTexture;
uniform sampler2D surfaceTexture;
uniform sampler2D responseTexture;
uniform float maximumRoughness;

out vec4 outColor;

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec4 surface = texelFetch(surfaceTexture, pixel, 0);
  vec4 response = texelFetch(responseTexture, pixel, 0);
  float depth = texelFetch(depthTexture, pixel, 0).r;

  outColor = vec4(0.0);

  if (depth >= 1.0 || response.a == 0.0 || surface.a >= maximumRoughness) {
    return;
  }

  vec2 fullSize = vec2(textureSize(depthTexture, 0));
  ivec2 size = textureSize(reflectionTexture, 0);
  vec2 position = gl_FragCoord.xy / fullSize * vec2(size);
  vec3 normal = normalize(surface.xyz * 2.0 - 1.0);
  float linearDepth = reconstructDepth(depth, camera.clipPlanes);
  float roughness = surface.a;
  float spread = 0.36 + 2.4 * roughness * roughness;
  vec3 correction = vec3(0.0);
  float weightSum = 0.0;

  // Joint upsampling keeps bright reflections off unrelated surfaces at silhouettes.
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      ivec2 samplePixel = clamp(ivec2(position) + ivec2(x, y), ivec2(0), size - 1);
      vec2 center = vec2(samplePixel) + 0.5;
      ivec2 guide = ivec2(center * fullSize / vec2(size));
      float sampleDepth = reconstructDepth(texelFetch(depthTexture, guide, 0).r, camera.clipPlanes);
      vec4 neighbor = texelFetch(surfaceTexture, guide, 0);
      vec3 sampleNormal = normalize(neighbor.xyz * 2.0 - 1.0);
      float delta = abs(linearDepth - sampleDepth) / max(linearDepth, 0.01);
      vec2 offset = (center - position) / spread;
      float weight =
        exp(-0.5 * dot(offset, offset) - 80.0 * delta - 12.0 * abs(roughness - neighbor.a)) *
        smoothstep(0.8, 0.99, dot(normal, sampleNormal));

      correction += texelFetch(reflectionTexture, samplePixel, 0).rgb * weight;
      weightSum += weight;
    }
  }

  float visibility = 1.0 - smoothstep(0.65 * maximumRoughness, maximumRoughness, roughness);
  vec3 contribution = correction * (response.rgb * response.rgb) * visibility / max(0.05, weightSum);

  outColor = vec4(contribution, 1.0);
}
