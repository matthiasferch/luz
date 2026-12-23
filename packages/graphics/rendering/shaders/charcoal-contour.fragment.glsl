uniform highp sampler2D sceneDepth;
uniform highp sampler2D silhouetteDepth;
uniform float smudgeOffset;
uniform vec4 maskTransform;
uniform vec2 strokeOrigin;
uniform float contourWidth;
uniform float contourIrregularity;
uniform float smudgeStrength;
uniform float contourDetail;
uniform float haloRadius;
uniform float glowStrength;
uniform float sparkleStrength;
uniform float elapsedTime;

out vec4 outColor;

float sampleSilhouette(vec2 pixel) {
  ivec2 coordinate = ivec2(floor(pixel * maskTransform.zw - maskTransform.xy));
  ivec2 dimensions = textureSize(silhouetteDepth, 0);

  if (any(lessThan(coordinate, ivec2(0))) || any(greaterThanEqual(coordinate, dimensions))) {
    return 1.0;
  }

  return texelFetch(silhouetteDepth, coordinate, 0).r;
}

float calculateStrokeGrain(vec2 point) {
  vec3 seed = fract(point.xyx * vec3(0.1031, 0.103, 0.0973));

  seed += dot(seed, seed.yzx + 33.33);

  return fract((seed.x + seed.y) * seed.z);
}

float sampleDust(vec2 paper) {
  vec2 cell = floor(paper);
  vec2 fraction = smoothstep(vec2(0.0), vec2(1.0), fract(paper));
  float lower = mix(calculateStrokeGrain(cell), calculateStrokeGrain(cell + vec2(1.0, 0.0)), fraction.x);
  float upper = mix(calculateStrokeGrain(cell + vec2(0.0, 1.0)), calculateStrokeGrain(cell + vec2(1.0)), fraction.x);

  return mix(lower, upper, fraction.y);
}

// Rotate a golden-angle spiral by the paper grain to break up rings around the silhouette.
float sampleHalo(vec2 pixel, float receiver, float grain) {
  float coverage = 0.0;
  float angle = 2.0 * PI * grain;
  vec2 direction = vec2(cos(angle), sin(angle));

  for (int index = 0; index < 20; index++) {
    float distanceAlong = (float(index) + 0.5) / 20.0;
    float depth = sampleSilhouette(pixel + direction * haloRadius * distanceAlong);

    if (depth < receiver) {
      coverage += 1.0 - distanceAlong;
    }

    direction =
      mat2(
        -0.737369,  0.67549 ,
        -0.67549 , -0.737369
      ) *
      direction;
  }

  return coverage / 10.0;
}

float calculateSparkle(vec2 paper) {
  const float spacing = 8.0;

  vec2 grid = paper / spacing;
  vec2 cell = floor(grid);
  float seed = calculateStrokeGrain(cell + 13.0);
  vec2 offset = vec2(calculateStrokeGrain(cell + 7.0), calculateStrokeGrain(cell - 31.0));
  vec2 delta = (fract(grid) - 0.5 - (offset - 0.5) * 0.6) * spacing;
  float pulse = 0.5 + 0.5 * sin(elapsedTime * (1.4 + seed) + seed * 37.0);
  float point = exp2(-dot(delta, delta) * 1.75);
  float density = smoothstep(0.41 + 0.46 * contourDetail, 0.73 + 0.26 * contourDetail, seed);

  return point * density * pulse * pulse;
}

void main() {
  vec2 pixel = gl_FragCoord.xy;

  if (sampleSilhouette(pixel) < 1.0) {
    discard;
  }

  float receiver = texelFetch(sceneDepth, ivec2(pixel), 0).r;
  vec2 paper = pixel - strokeOrigin;
  float grain = calculateStrokeGrain(floor(paper));
  float tooth = sampleDust(paper * 0.26);
  float variation = contourIrregularity * (1.1 * (grain - 0.5) + 0.56 * (tooth - 0.5));
  float radius = max(0.66, contourWidth * (1.0 + variation * 1.7));
  float edge = 0.0;

  for (int index = 0; index < 8; index++) {
    float angle = float(index) * (PI * 0.25);
    vec2 direction = vec2(cos(angle), sin(angle));
    float edgeDepth = sampleSilhouette(pixel + direction * radius);

    if (edgeDepth < receiver) {
      edge += 0.25;
    }
  }

  float opacity = min(edge, 1.0) * mix(0.73, 0.27 + 0.63 * grain, contourIrregularity);
  float distanceAccent = 1.0 - contourDetail;

  if (abs(smudgeOffset) > 0.5) {
    float dust = 0.0;
    float pressure = sampleDust(paper * vec2(0.043, 0.057));
    float reach = smudgeOffset * (0.57 + 0.49 * pressure + 0.2 * tooth);
    float offset = calculateStrokeGrain(floor(paper) + 19.0);
    vec2 drag = vec2(reach, abs(reach) * (0.082 + 0.24 * (tooth - 0.5) + 0.32 * (offset - 0.5)));

    for (int index = 0; index < 8; index++) {
      float distanceAlong = (float(index) + grain) * 0.125;
      float depth = sampleSilhouette(pixel + drag * distanceAlong);

      if (depth < receiver) {
        dust += 0.25 * (1.0 - distanceAlong);
      }
    }

    float pigment = 0.81 + 0.47 * tooth + 0.46 * (grain - 0.5) + 0.57 * (pressure - 0.5);
    float flecks = smoothstep(0.82, 1.12, grain + 0.63 * (tooth - 0.5)) * sqrt(dust);

    opacity = max(opacity, smudgeStrength * (dust * pigment + flecks * (0.39 + 0.57 * distanceAccent)));
  }

  opacity = clamp(opacity * min(1.0, contourWidth), 0.0, 1.0);

  float glow = 0.0;
  float sparkle = 0.0;

  if (haloRadius > 0.0) {
    float coverage = sampleHalo(pixel, receiver, grain);

    glow = glowStrength * (1.0 - contourDetail * 0.62) * (coverage + 0.075 * min(edge, 1.0));

    if (sparkleStrength > 0.0 && coverage > 0.0) {
      sparkle = sparkleStrength * smoothstep(0.0, 0.11, coverage) * calculateSparkle(paper);
    }
  }

  float lightOpacity = min(1.0, glow * 0.46 + sparkle);

  if (opacity < 0.018 && lightOpacity < 0.002) {
    discard;
  }

  float silver = smoothstep(0.73, 1.0, grain) * tooth * contourIrregularity;
  float chalk = smoothstep(0.3, 0.85, 0.56 * grain + 0.44 * tooth);
  float glint = distanceAccent * (0.085 + 0.915 * contourIrregularity * chalk);
  vec3 carbon = vec3(0.0012, 0.0014, 0.0038) + vec3(0.035, 0.036, 0.051) * silver;
  vec3 pigment = carbon + vec3(0.135, 0.13, 0.19) * glint;
  vec3 radiance = vec3(0.59, 0.66, 1.0) * glow + vec3(2.4, 2.7, 3.2) * sparkle;

  // The transparent pipeline expects straight alpha, including outside the charcoal edge.
  float alpha = mix(opacity, 1.0, lightOpacity);

  outColor = vec4((pigment * opacity + radiance) / alpha, alpha);
}
