uniform sampler2D sceneTexture;
uniform sampler2D depthTexture;
uniform sampler2D ambientOcclusionTexture;
uniform sampler2D skyTexture;
uniform samplerCube skyCube;
uniform sampler2D bloomTexture;
uniform float environmentRotation;

uniform float elapsedTime;

uniform bool isDepthVisualized;
uniform bool isScreenOcclusionVisualized;
uniform bool isGammaCorrectionEnabled;
uniform bool isToneMappingEnabled;
uniform bool isBloomEnabled;
uniform bool isDepthOfFieldEnabled;
uniform bool isDepthOfFieldOverridden;
uniform bool isDepthOfFieldVisualized;
uniform float depthOfFieldFocusDistance;
uniform float depthOfFieldFocalLength;
uniform float depthOfFieldSensorHeight;
uniform float depthOfFieldFStop;
uniform float depthOfFieldMaximumBlurRadius;
uniform sampler2D depthOfFieldBackgroundTexture;
uniform sampler2D depthOfFieldForegroundTexture;
uniform sampler2D depthOfFieldBackingDepthTexture;
uniform float bloomIntensity;
uniform bool isCubeSkyEnabled;
uniform bool isVolumetricLightVisualized;

uniform mat4 backgroundReconstructionMatrix;
uniform bool isAtmosphereEnabled;
uniform vec4 auroraColor;
uniform vec4 auroraSecondaryColor;
uniform vec2 auroraAngles;
uniform vec4 stardustColor;
uniform float stardustSpeed;
uniform vec4 heightFogColor;
uniform vec3 heightFogSettings;

out vec4 fragmentColor;

// Integer angular frequencies keep both curtains continuous across the longitude seam.
vec3 sampleAurora(float longitude, float latitude) {
  float azimuth = longitude + auroraAngles.y;
  float time = elapsedTime * auroraSecondaryColor.a;
  float phase = 16.0 * azimuth + 0.26 * sin(5.0 * azimuth + time * 0.16) + 0.15 * sin(9.0 * azimuth - time * 0.13);
  float ridge =
    auroraAngles.x + 0.053 * sin(phase) + 0.005 * sin(3.0 * phase + time * 0.22) + 0.014 * sin(4.0 * azimuth + 0.75);
  float delta = latitude - ridge;

  // Keep the curtain modulation broad enough to avoid stripes at low resolutions.
  float rays = 0.83 + 0.035 * sin(4.0 * phase - delta * 11.0 + time * 0.6);
  float curtain = exp2(-abs(delta) * (delta > 0.0 ? 54.0 : 190.0)) * rays;
  float edge = 0.82 * exp2(-delta * delta * 500000.0);
  float fold = delta - 0.018 * sin(2.0 * phase + 0.31 * sin(time * 0.24));
  float silk = exp2(-abs(fold) * (fold > 0.0 ? 63.0 : 540.0));
  float veil = (0.54 + 0.46 * cos(phase - 0.18)) * (0.78 + 0.22 * cos(6.0 * azimuth + 1.2));
  float echo = delta + 0.038 - 0.031 * sin(phase - 0.1 + 0.24 * sin(time * 0.2));
  float violet = 0.46 * exp2(-abs(echo) * (echo > 0.0 ? 48.0 : 140.0)) + 0.41 * exp2(-echo * echo * 270000.0);
  vec3 primary = auroraColor.rgb * (curtain + edge + 0.47 * silk) * veil;
  vec3 secondary = auroraSecondaryColor.rgb * violet * rays * (0.5 + 0.5 * cos(phase + 0.9));

  return auroraColor.a * (primary + secondary);
}

float sampleStardust(float longitude, float latitude) {
  // Wrap the cell index as well as the position so a full orbit has no join.
  vec2 grid = vec2(longitude, latitude + elapsedTime * stardustSpeed * 0.001) * (264.0 / (2.0 * PI));
  vec2 cell = floor(grid);

  cell.x = mod(cell.x, 264.0);

  vec3 seed = fract(vec3(cell.xyx) * vec3(0.1031, 0.103, 0.0973));

  seed += dot(seed, seed.yzx + 33.33);

  vec3 randomValue = fract((seed.xxy + seed.yzz) * seed.zyx);
  vec2 offset = fract(grid) - mix(vec2(0.17), vec2(0.83), randomValue.xy);
  float glimmer = 0.7 + 0.3 * sin(randomValue.x * 155.0 + elapsedTime * stardustSpeed);
  float radius = mix(0.011, 0.031, randomValue.y * randomValue.y);
  float glow = exp2(-dot(offset, offset) / (radius * radius));

  return randomValue.z < stardustColor.a
    ? glow * glimmer * (0.055 + 0.31 * randomValue.x)
    : 0.0;
}

vec3 sampleSky(vec2 textureCoordinates) {
  vec4 worldFar = reconstructPosition(backgroundReconstructionMatrix, textureCoordinates, 1.0);
  mat4 inverseView = backgroundReconstructionMatrix * camera.projectionMatrix;
  vec4 cameraWorld = inverseView * vec4(0.0, 0.0, 0.0, 1.0);
  vec3 direction = normalize(worldFar.xyz - cameraWorld.xyz);
  float rotationCosine = cos(environmentRotation);
  float rotationSine = sin(environmentRotation);
  vec3 rotatedDirection = vec3(
    rotationCosine * direction.x - rotationSine * direction.z,
    direction.y,
    rotationSine * direction.x + rotationCosine * direction.z
  );

  vec3 sky;

  if (isCubeSkyEnabled) {
    sky = texture(skyCube, rotatedDirection).rgb;
  } else {
    float u = atan(rotatedDirection.z, rotatedDirection.x) / (2.0 * PI) + 0.5;
    float v = 0.5 - asin(clamp(rotatedDirection.y, -1.0, 1.0)) / PI;

    sky = pow(texture(skyTexture, vec2(u, v)).rgb, vec3(2.2));
  }

  if (isAtmosphereEnabled) {
    float longitude = atan(rotatedDirection.z, rotatedDirection.x);
    float latitude = asin(clamp(rotatedDirection.y, -1.0, 1.0));

    if (auroraColor.a > 0.0) {
      sky += sampleAurora(longitude, latitude);
    }

    if (stardustColor.a > 0.0) {
      sky += stardustColor.rgb * sampleStardust(longitude, latitude);
    }
  }

  return sky;
}

vec3 sampleScene(vec2 textureCoordinates) {
  vec4 sceneSample = texture(sceneTexture, textureCoordinates);
  float depth = texture(depthTexture, textureCoordinates).r;
  bool isSky = depth >= 1.0 - 1e-6 && sceneSample.a <= 1e-6;
  vec3 color = isSky ? sampleSky(textureCoordinates) : sceneSample.rgb;

  if (isAtmosphereEnabled && heightFogColor.a > 0.0) {
    // A common background plane keeps wisps continuous across sky and column silhouettes.
    vec3 nearPoint = reconstructPosition(backgroundReconstructionMatrix, textureCoordinates, 0.0).xyz;
    vec3 farPoint = reconstructPosition(backgroundReconstructionMatrix, textureCoordinates, 1.0).xyz;
    float fraction = (heightFogSettings.z - camera.clipPlanes.x) / (camera.clipPlanes.y - camera.clipPlanes.x);
    vec3 backdrop = mix(nearPoint, farPoint, clamp(fraction, 0.0, 1.0));
    float height = isSky ? backdrop.y : reconstructPosition(camera.reconstructionMatrix, textureCoordinates, depth).y;
    float fog = smoothstep(0.0, heightFogSettings.y, heightFogSettings.x - height);

    if (fog > 0.0) {
      float phase = dot(backdrop.xz, vec2(1.2, 2.7)) / heightFogSettings.y + elapsedTime * 0.04;
      float level = (heightFogSettings.x - backdrop.y) / heightFogSettings.y;
      float wisp = level - 0.78 - 0.12 * sin(phase) - 0.024 * sin(phase * 3.0);
      float light = 0.78 + 0.32 * exp2(-abs(wisp) * 16.0) + 0.12 * sin(phase - level * 5.0);

      color = mix(color, heightFogColor.rgb * light, fog * heightFogColor.a);
    }
  }

  return color;
}

float reconstructDepthOfFieldLinearDepth(vec2 textureCoordinates) {
  float depth = texture(depthTexture, textureCoordinates).r;

  return depth >= 1.0 - 1e-6
    ? camera.clipPlanes.y
    : reconstructDepth(depth, camera.clipPlanes);
}

float calculateEffectiveFocusDistance() {
  return isDepthOfFieldOverridden
    ? depthOfFieldFocusDistance
    : camera.focusDistance;
}

float calculateEffectiveFocalLength() {
  return isDepthOfFieldOverridden
    ? depthOfFieldFocalLength
    : camera.focalLength;
}

float calculateEffectiveSensorHeight() {
  return isDepthOfFieldOverridden
    ? depthOfFieldSensorHeight
    : camera.sensorHeight;
}

float calculateEffectiveFStop() {
  return isDepthOfFieldOverridden
    ? depthOfFieldFStop
    : camera.fStop;
}

float calculateCircleOfConfusionRadius(float linearDepth, float viewportHeight) {
  // Blender stores lens and sensor dimensions in millimeters. luz world units
  // follow Blender's default meter scale, so convert the optical values to meters.
  float focalLength = max(calculateEffectiveFocalLength() * 0.001, 1e-6);
  float sensorHeight = max(calculateEffectiveSensorHeight() * 0.001, 1e-6);
  float focusDistance = max(calculateEffectiveFocusDistance(), focalLength + 1e-4);
  float fStop = max(calculateEffectiveFStop(), 0.1);
  float subjectDistance = max(linearDepth, focalLength + 1e-4);
  float circleDiameter =
    focalLength *
    focalLength *
    abs(subjectDistance - focusDistance) /
    (fStop * (focusDistance - focalLength) * subjectDistance);

  return clamp(0.5 * circleDiameter / sensorHeight * viewportHeight, 0.0, max(depthOfFieldMaximumBlurRadius, 0.0));
}

float calculateSignedCircleOfConfusionRadius(float linearDepth, float viewportHeight) {
  float radius = calculateCircleOfConfusionRadius(linearDepth, viewportHeight);

  return linearDepth < calculateEffectiveFocusDistance()
    ? -radius
    : radius;
}

vec3 visualizeCircleOfConfusion(vec2 textureCoordinates, float viewportHeight) {
  float linearDepth = reconstructDepthOfFieldLinearDepth(textureCoordinates);
  float focusDistance = calculateEffectiveFocusDistance();
  float radius = calculateCircleOfConfusionRadius(linearDepth, viewportHeight);
  float blurAmount = radius / max(depthOfFieldMaximumBlurRadius, 1.0);
  vec3 regionColor = linearDepth < focusDistance ? vec3(0.1, 0.4, 1.0) : vec3(1.0, 0.3, 0.05);

  // Green marks the focused band. Blue is foreground blur; orange is background blur.
  return mix(vec3(0.1, 1.0, 0.2), regionColor, clamp(blurAmount, 0.0, 1.0));
}

vec3 visualizeSceneDepth(float depth, vec2 clipPlanes) {
  // The depth buffer's clear value represents sky/background rather than a
  // measurable surface. Keep it distinct from geometry at the far clip plane.
  if (depth >= 1.0 - 1e-6) {
    return vec3(0.18, 0.04, 0.28);
  }

  float linearDepth = reconstructDepth(depth, clipPlanes);
  float nearPlane = max(clipPlanes.x, 1e-4);
  float farPlane = max(clipPlanes.y, nearPlane + 1e-4);

  // Perspective depth spans orders of magnitude. A logarithmic scale gives
  // nearby scene geometry enough of the color range even with a distant far plane.
  float normalizedDepth = clamp(
    log2(max(linearDepth, nearPlane) / nearPlane) / max(log2(farPlane / nearPlane), 1e-4),
    0.0,
    1.0
  );

  vec3 nearColor = vec3(0.1, 0.4, 1.0);
  vec3 middleColor = vec3(0.1, 1.0, 0.2);
  vec3 farColor = vec3(1.0, 0.3, 0.05);

  return normalizedDepth < 0.5
    ? mix(nearColor, middleColor, normalizedDepth * 2.0)
    : mix(middleColor, farColor, (normalizedDepth - 0.5) * 2.0);
}

vec3 sampleDepthOfFieldBackground(vec2 textureCoordinates) {
  ivec2 layerSize = textureSize(depthOfFieldBackgroundTexture, 0);
  vec2 layerPosition = textureCoordinates * vec2(layerSize) - 0.5;
  ivec2 baseCoordinate = ivec2(floor(layerPosition));
  vec2 fraction = fract(layerPosition);
  float centerDepth = reconstructDepthOfFieldLinearDepth(textureCoordinates);
  bool isForeground =
    calculateSignedCircleOfConfusionRadius(centerDepth, float(textureSize(depthTexture, 0).y)) < -0.25;

  if (isForeground) {
    float backingDepth = texture(depthOfFieldBackingDepthTexture, textureCoordinates).r;

    centerDepth = backingDepth >= 1.0 - 1e-6 ? camera.clipPlanes.y : reconstructDepth(backingDepth, camera.clipPlanes);
  }

  vec3 color = vec3(0.0);
  float weightSum = 0.0;
  float closestDifference = 1e20;
  vec3 closestColor = vec3(0.0);

  // Depth-guided reconstruction prevents half-resolution far colors from
  // crossing a sharp focused boundary. The foreground layer is intentionally
  // upsampled without this rejection because it must bleed across silhouettes.
  for (int y = 0; y < 2; ++y) {
    for (int x = 0; x < 2; ++x) {
      ivec2 coordinate = clamp(baseCoordinate + ivec2(x, y), ivec2(0), layerSize - 1);
      vec2 sampleTextureCoordinates = (vec2(coordinate) + 0.5) / vec2(layerSize);
      vec2 axisWeight = mix(1.0 - fraction, fraction, vec2(float(x), float(y)));
      float bilinearWeight = axisWeight.x * axisWeight.y;
      vec4 sampleLayer = texelFetch(depthOfFieldBackgroundTexture, coordinate, 0);
      float sampleDepth = sampleLayer.a * camera.clipPlanes.y;
      float relativeDepthDifference = abs(sampleDepth - centerDepth) / max(min(sampleDepth, centerDepth), 0.1);

      if (relativeDepthDifference < closestDifference) {
        closestDifference = relativeDepthDifference;
        closestColor = sampleLayer.rgb;
      }

      if (relativeDepthDifference > 0.05) {
        continue;
      }

      float depthWeight = exp(-6.0 * relativeDepthDifference);
      float weight = bilinearWeight * depthWeight;

      color += sampleLayer.rgb * weight;
      weightSum += weight;
    }
  }

  return weightSum > 1e-4
    ? color / weightSum
    : closestDifference <= 0.05
      ? closestColor
      : sampleScene(textureCoordinates);
}

vec3 sampleDepthOfField(vec2 textureCoordinates) {
  vec3 background = sampleDepthOfFieldBackground(textureCoordinates);
  vec4 foregroundColor = texture(depthOfFieldForegroundTexture, textureCoordinates);

  return background * (1.0 - foregroundColor.a) + foregroundColor.rgb;
}

void main() {
  vec2 clipPlanes = camera.clipPlanes;

  if (isDepthVisualized && !isVolumetricLightVisualized) {
    vec2 textureSize = vec2(textureSize(depthTexture, 0).xy);
    vec2 screenSpaceCoordinates = gl_FragCoord.xy / textureSize;

    float depth = texture(depthTexture, screenSpaceCoordinates).r;

    fragmentColor = vec4(visualizeSceneDepth(depth, clipPlanes), 1.0);

    return;
  }

  if (isScreenOcclusionVisualized && !isVolumetricLightVisualized) {
    vec2 ambientOcclusionSize = vec2(textureSize(ambientOcclusionTexture, 0));
    vec2 ambientOcclusionCoordinates = gl_FragCoord.xy / ambientOcclusionSize;

    fragmentColor = vec4(vec3(texture(ambientOcclusionTexture, ambientOcclusionCoordinates).r), 1.0);

    return;
  }

  vec2 textureSize = vec2(textureSize(sceneTexture, 0).xy);
  vec2 screenSpaceCoordinates = gl_FragCoord.xy / textureSize;
  bool isDepthOfFieldActive = isDepthOfFieldEnabled && camera.isDepthOfFieldEnabled;

  if (isDepthOfFieldVisualized && !isVolumetricLightVisualized) {
    fragmentColor = vec4(visualizeCircleOfConfusion(screenSpaceCoordinates, textureSize.y), 1.0);

    return;
  }

  vec3 color = sampleVolumetricLighting(screenSpaceCoordinates, volumetricSceneDepthTexture);

  if (!isVolumetricLightVisualized) {
    color += isDepthOfFieldActive ? sampleDepthOfField(screenSpaceCoordinates) : sampleScene(screenSpaceCoordinates);
  }

  if (isBloomEnabled && !isVolumetricLightVisualized) {
    color += bloomIntensity * texture(bloomTexture, screenSpaceCoordinates).rgb;
  }

  if (isToneMappingEnabled) {
    color = applyToneMapping(color);
  }

  if (isGammaCorrectionEnabled) {
    color = calculateGammaCorrection(color);
  }

  fragmentColor = vec4(clamp(color, vec3(-65504.0), vec3(65504.0)), 1.0);
}
