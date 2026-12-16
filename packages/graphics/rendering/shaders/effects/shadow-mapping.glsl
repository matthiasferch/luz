const vec2 SHADOW_POISSON[16] = vec2[](
  vec2(-0.94201624, -0.39906216),
  vec2(0.94558609, -0.76890725),
  vec2(-0.0941841, -0.9293887),
  vec2(0.34495938, 0.2938776),
  vec2(-0.91588581, 0.45771432),
  vec2(-0.81544232, -0.87912464),
  vec2(-0.38277543, 0.27676845),
  vec2(0.97484398, 0.75648379),
  vec2(0.44323325, -0.97511554),
  vec2(0.53742981, -0.4737342),
  vec2(-0.26496911, -0.41893023),
  vec2(0.79197514, 0.19090188),
  vec2(-0.2418884, 0.99706507),
  vec2(-0.81409955, 0.9143759),
  vec2(0.19984126, 0.78641367),
  vec2(0.14383161, -0.1410079)
);

uniform float shadowGrain;
uniform bool areTintedShadowsEnabled;
uniform sampler2D shadowTintTexture;
uniform highp sampler2D shadowTintDepthTexture;

float calculateShadowHash(vec2 coordinates) {
  vec3 value = fract(vec3(coordinates.xyx) * 0.1031);

  value += dot(value, value.yzx + 33.33);

  return fract((value.x + value.y) * value.z);
}

vec2 rotateShadowSample(vec2 sampleOffset, float angle) {
  float sine = sin(angle);
  float cosine = cos(angle);

  return vec2(cosine * sampleOffset.x - sine * sampleOffset.y, sine * sampleOffset.x + cosine * sampleOffset.y);
}

vec2 calculateShadowDepthGradient(vec3 coordinates) {
  vec3 derivativeX = dFdx(coordinates);
  vec3 derivativeY = dFdy(coordinates);
  float determinant = derivativeX.x * derivativeY.y - derivativeX.y * derivativeY.x;
  float derivativeScale = length(derivativeX.xy) * length(derivativeY.xy);

  if (abs(determinant) <= max(derivativeScale * 0.000001, 0.00000000000000000001)) {
    return vec2(0.0);
  }

  return vec2(
    derivativeY.y * derivativeX.z - derivativeX.y * derivativeY.z,
    derivativeX.x * derivativeY.z - derivativeY.x * derivativeX.z
  ) /
  determinant;
}

vec2 calculateShadowSampleCoordinates(vec2 coordinates, vec2 resolution) {
  // Match the nearest depth texel so the receiver plane is evaluated at its center.
  return (clamp(floor(coordinates * resolution), vec2(0.0), resolution - 1.0) + 0.5) / resolution;
}

float linearizeShadowDepth(float depth) {
  float normalizedDeviceDepth = depth * 2.0 - 1.0;
  float nearPlane = light.clipPlanes.x;
  float farPlane = light.clipPlanes.y;

  if (light.isDirectional) {
    return mix(nearPlane, farPlane, depth);
  }

  return 2.0 * nearPlane * farPlane / (farPlane + nearPlane - normalizedDeviceDepth * (farPlane - nearPlane));
}

vec2 calculatePointShadowCoordinates(vec3 lightToPosition, vec2 atlasSize, out vec3 sampleDirection) {
  vec3 magnitude = abs(lightToPosition);
  vec2 coordinates;
  float face;
  float faceDistance;

  if (magnitude.x >= magnitude.y && magnitude.x >= magnitude.z) {
    face = lightToPosition.x >= 0.0 ? 0.0 : 1.0;
    coordinates = vec2(lightToPosition.x >= 0.0 ? -lightToPosition.z : lightToPosition.z, -lightToPosition.y);
    faceDistance = magnitude.x;
  } else if (magnitude.y >= magnitude.z) {
    face = lightToPosition.y >= 0.0 ? 2.0 : 3.0;
    coordinates = vec2(lightToPosition.x, lightToPosition.y >= 0.0 ? lightToPosition.z : -lightToPosition.z);
    faceDistance = magnitude.y;
  } else {
    face = lightToPosition.z >= 0.0 ? 4.0 : 5.0;
    coordinates = vec2(lightToPosition.z >= 0.0 ? lightToPosition.x : -lightToPosition.x, -lightToPosition.y);
    faceDistance = magnitude.z;
  }

  float faceSize = floor(min(atlasSize.x / 3.0, atlasSize.y / 2.0));
  vec2 faceOrigin = vec2(mod(face, 3.0), floor(face / 3.0)) * faceSize;

  coordinates = (coordinates / max(faceDistance, 0.000001) * 0.5 + 0.5) * faceSize;
  coordinates = clamp(floor(coordinates), vec2(0.0), vec2(faceSize - 1.0)) + 0.5;

  vec2 faceCoordinates = coordinates * (2.0 / faceSize) - 1.0;

  if (face < 2.0) {
    sampleDirection = vec3(
      face == 0.0
        ? 1.0
        : -1.0,
      -faceCoordinates.y,
      face == 0.0
        ? -faceCoordinates.x
        : faceCoordinates.x
    );
  } else if (face < 4.0) {
    sampleDirection = vec3(
      faceCoordinates.x,
      face == 2.0
        ? 1.0
        : -1.0,
      face == 2.0
        ? faceCoordinates.y
        : -faceCoordinates.y
    );
  } else {
    sampleDirection = vec3(
      face == 4.0
        ? faceCoordinates.x
        : -faceCoordinates.x,
      -faceCoordinates.y,
      face == 4.0
        ? 1.0
        : -1.0
    );
  }

  return (faceOrigin + coordinates) / atlasSize;
}

vec3 sampleShadowTint(vec2 coordinates, float receiverDepth) {
  float glassDepth = texture(shadowTintDepthTexture, coordinates).r;

  return glassDepth < receiverDepth
    ? texture(shadowTintTexture, coordinates).rgb
    : vec3(1.0);
}

vec3 calculateShadowTint(vec2 coordinates, float receiverDepth, vec2 depthGradient) {
  if (!areTintedShadowsEnabled) {
    return vec3(1.0);
  }

  // Compare depth before interpolation so the tint cannot leak onto surfaces in front of the glass.
  vec2 resolution = vec2(textureSize(shadowTintTexture, 0));
  vec2 position = coordinates * resolution - 0.5;
  vec2 fraction = fract(position);
  vec3 transmission = vec3(0.0);

  for (int index = 0; index < 4; index++) {
    vec2 corner = vec2(index % 2, index / 2);
    vec2 center = (clamp(floor(position) + corner, vec2(0.0), resolution - 1.0) + 0.5) / resolution;
    vec2 weight = mix(1.0 - fraction, fraction, corner);
    float depth = receiverDepth + dot(depthGradient, center - coordinates);

    transmission += weight.x * weight.y * sampleShadowTint(center, min(depth, 1.0));
  }

  return transmission;
}

// A fixed bias in perspective depth opens a widening gap at distant contacts.
// Convert a fraction of one texel to depth at the receiver, with a small precision floor.
float calculatePerspectiveShadowBias(float depth, float normalLightDot, float texelAngle) {
  float depthScale = light.clipPlanes.y / (light.clipPlanes.y - light.clipPlanes.x) - depth;
  float texelBias = 0.06 + 0.35 * (1.0 - clamp(normalLightDot, 0.0, 1.0));

  return max(0.000002, depthScale * texelAngle * texelBias);
}

float calculatePointReceiverDepth(
  vec3 lightToPosition,
  vec3 receiverNormal,
  vec3 samplePosition,
  vec3 sampleDirection
) {
  float nearDistance = light.clipPlanes.x;
  float farDistance = light.clipPlanes.y;
  float receiverDistance = dot(receiverNormal, lightToPosition);
  float minimumDenominator = max(length(receiverNormal) * 0.000001, 0.00000000000000000001);
  float faceDistance = max(max(abs(samplePosition.x), abs(samplePosition.y)), abs(samplePosition.z));
  float denominator = dot(receiverNormal, sampleDirection);

  // Intersect the actual depth texel's ray with the receiver plane, including across cube faces.
  if (abs(denominator) > minimumDenominator) {
    faceDistance = receiverDistance / denominator;
  }

  return farDistance / (farDistance - nearDistance) -
  farDistance * nearDistance / ((farDistance - nearDistance) * max(faceDistance, 0.000001));
}

float calculatePointShadow(highp sampler2D shadowMap, vec3 lightToPosition, float normalLightDot, vec3 receiverNormal) {
  vec2 atlasSize = vec2(textureSize(shadowMap, 0));
  float faceSize = floor(min(atlasSize.x / 3.0, atlasSize.y / 2.0));
  float distanceToLight = length(lightToPosition);

  if (faceSize < 1.0 || distanceToLight < 0.000001) {
    return 1.0;
  }

  vec3 direction = lightToPosition / distanceToLight;
  vec3 tangent = normalize(cross(direction, abs(direction.z) < 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0)));
  vec3 bitangent = cross(direction, tangent);
  float radius = 2.0 * distanceToLight / faceSize * max(1.0, 10.0 * faceSize / 1024.0 * max(light.softness, 0.0));
  float visibility = 0.0;

  for (int sampleIndex = 0; sampleIndex < 16; ++sampleIndex) {
    vec2 offset = SHADOW_POISSON[sampleIndex] * radius;
    vec3 samplePosition = lightToPosition + tangent * offset.x + bitangent * offset.y;
    vec3 sampleDirection;
    vec2 coordinates = calculatePointShadowCoordinates(samplePosition, atlasSize, sampleDirection);
    float depth = calculatePointReceiverDepth(lightToPosition, receiverNormal, samplePosition, sampleDirection);
    float bias = calculatePerspectiveShadowBias(depth, normalLightDot, 2.0 / faceSize);

    visibility += depth < 0.0 || depth > 1.0 ? 1.0 : step(depth - bias, texture(shadowMap, coordinates).r);
  }

  return visibility / 16.0;
}

vec3 calculateShadow(
  highp sampler2D shadowMap,
  vec4 lightProjection,
  vec3 surfaceNormal,
  vec3 surfaceToLight,
  vec3 worldPosition
) {
  float normalLightDot = max(dot(normalize(surfaceNormal), normalize(surfaceToLight)), 0.0);

  if (light.isPoint) {
    vec3 receiverNormal = cross(dFdx(worldPosition), dFdy(worldPosition));

    vec3 lightToPosition = worldPosition - light.translation;
    float visibility = calculatePointShadow(shadowMap, lightToPosition, normalLightDot, receiverNormal);

    if (!areTintedShadowsEnabled || visibility == 0.0) {
      return vec3(visibility);
    }

    vec3 sampleDirection;
    vec2 atlasSize = vec2(textureSize(shadowTintTexture, 0));
    float faceSize = floor(min(atlasSize.x / 3.0, atlasSize.y / 2.0));
    vec2 coordinates = calculatePointShadowCoordinates(lightToPosition, atlasSize, sampleDirection);
    float depth = calculatePointReceiverDepth(lightToPosition, receiverNormal, lightToPosition, sampleDirection);
    float bias = calculatePerspectiveShadowBias(depth, normalLightDot, 2.0 / faceSize);

    return depth > 0.0 && depth < 1.0
      ? visibility * sampleShadowTint(coordinates, depth - bias)
      : vec3(visibility);
  }

  vec3 projectedCoordinates = lightProjection.xyz / max(lightProjection.w, 0.000001);

  // Derivatives must be evaluated before fragments leave the shadow-map coverage.
  vec2 depthGradient = calculateShadowDepthGradient(projectedCoordinates);
  bool isInRange =
    lightProjection.w > 0.0 &&
    projectedCoordinates.x >= 0.0 &&
    projectedCoordinates.x <= 1.0 &&
    projectedCoordinates.y >= 0.0 &&
    projectedCoordinates.y <= 1.0 &&
    projectedCoordinates.z >= 0.0 &&
    projectedCoordinates.z <= 1.0;

  if (!isInRange) {
    return vec3(1.0);
  }

  vec2 shadowResolution = vec2(textureSize(shadowMap, 0));
  float bias;

  if (light.isDirectional) {
    vec2 worldTexelSize = light.shadowSize / shadowResolution;
    float worldBias = max(worldTexelSize.x, worldTexelSize.y) * (0.1 + 0.75 * (1.0 - normalLightDot));

    bias = worldBias / (light.clipPlanes.y - light.clipPlanes.x);
  } else {
    float texelAngle = 2.0 * tan(radians(light.coneAngle * 0.5)) / shadowResolution.y;

    bias = calculatePerspectiveShadowBias(projectedCoordinates.z, normalLightDot, texelAngle);
  }

  float receiverDepth = projectedCoordinates.z - bias;
  vec2 texelSize = 1.0 / shadowResolution;

  // Always cover at least one texel so hard shadows still receive spatial antialiasing.
  float resolutionScale = max(shadowResolution.x, shadowResolution.y) / 1024.0;
  float lightRadiusTexels = 10.0 * resolutionScale * max(light.softness, 0.0);
  vec2 shadowCoordinates = projectedCoordinates.xy * shadowResolution;
  float rotation = calculateShadowHash(shadowCoordinates) * 2.0 * PI * clamp(shadowGrain, 0.0, 1.0);

  float receiverLinearDepth = linearizeShadowDepth(receiverDepth);
  float perspectiveScale = light.isDirectional
    ? 1.0
    : max((receiverLinearDepth - light.clipPlanes.x) / max(receiverLinearDepth, 0.0001), 0.0);
  float searchRadiusTexels = max(1.0, lightRadiusTexels * perspectiveScale);
  vec2 searchRadius = texelSize * searchRadiusTexels;

  float blockerDepthSum = 0.0;
  float blockerCount = 0.0;

  for (int sampleIndex = 0; sampleIndex < 16; ++sampleIndex) {
    vec2 sampleOffset = rotateShadowSample(SHADOW_POISSON[sampleIndex], rotation);
    vec2 sampleCoordinates = calculateShadowSampleCoordinates(
      projectedCoordinates.xy + sampleOffset * searchRadius,
      shadowResolution
    );
    float depthAdjustment = dot(depthGradient, sampleCoordinates - projectedCoordinates.xy);
    float sampledDepth = texture(shadowMap, sampleCoordinates).r - depthAdjustment;

    if (sampledDepth < receiverDepth) {
      blockerDepthSum += linearizeShadowDepth(sampledDepth);
      blockerCount += 1.0;
    }
  }

  vec3 tint = calculateShadowTint(projectedCoordinates.xy, receiverDepth, depthGradient);

  if (blockerCount == 0.0) {
    return tint;
  }

  float averageBlockerDepth = blockerDepthSum / blockerCount;
  float penumbraRatio = max((receiverLinearDepth - averageBlockerDepth) / max(averageBlockerDepth, 0.0001), 0.0);
  float filterRadiusTexels = clamp(
    lightRadiusTexels * (light.isDirectional ? 1.0 : penumbraRatio),
    1.0,
    max(1.0, 32.0 * resolutionScale)
  );
  vec2 filterRadius = texelSize * filterRadiusTexels;

  float visibility = 0.0;

  for (int sampleIndex = 0; sampleIndex < 16; ++sampleIndex) {
    vec2 sampleOffset = rotateShadowSample(SHADOW_POISSON[sampleIndex], rotation);
    vec2 sampleCoordinates = calculateShadowSampleCoordinates(
      projectedCoordinates.xy + sampleOffset * filterRadius,
      shadowResolution
    );
    float sampleReceiverDepth = receiverDepth + dot(depthGradient, sampleCoordinates - projectedCoordinates.xy);

    visibility += step(sampleReceiverDepth, texture(shadowMap, sampleCoordinates).r);
  }

  return tint * (visibility / 16.0);
}
