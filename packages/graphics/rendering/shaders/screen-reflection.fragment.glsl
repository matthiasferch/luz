uniform highp sampler2D depthTexture;
uniform highp sampler2D sceneTexture;
uniform sampler2D surfaceTexture;
uniform sampler2D responseTexture;
uniform sampler2D environmentSpecularTexture;
uniform samplerCube environmentSpecularCube;
uniform bool isCubeEnvironmentEnabled;
uniform float environmentSpecularMaximumLevelOfDetail;
uniform float environmentRotation;
uniform float environmentSpecularStrength;
uniform vec2 traceResolution;
uniform int reflectionStepCount;
uniform float reflectionIntensity;
uniform float maximumDistance;
uniform float fadeDistance;
uniform float maximumRoughness;

out vec4 outColor;

vec2 projectReflectionPoint(vec3 position) {
  vec4 clip = camera.projectionMatrix * vec4(position, 1.0);

  return clip.xy / clip.w * 0.5 + 0.5;
}

vec3 sampleReflectedEnvironment(vec3 direction, float roughness) {
  vec3 world = transpose(mat3(camera.viewMatrix)) * direction;
  float sine = sin(environmentRotation);
  float cosine = cos(environmentRotation);
  vec3 rotated = vec3(cosine * world.x - sine * world.z, world.y, sine * world.x + cosine * world.z);
  float level = roughness * environmentSpecularMaximumLevelOfDetail;

  if (isCubeEnvironmentEnabled) {
    return textureLod(environmentSpecularCube, rotated, level).rgb;
  }

  vec2 coordinates = vec2(0.5 + atan(rotated.z, rotated.x) / (2.0 * PI), 0.5 - asin(clamp(rotated.y, -1.0, 1.0)) / PI);

  return pow(textureLod(environmentSpecularTexture, coordinates, level).rgb, vec3(2.2));
}

void main() {
  ivec2 size = textureSize(depthTexture, 0);
  ivec2 pixel = ivec2(gl_FragCoord.xy * vec2(size) / traceResolution);
  vec2 coordinates = (vec2(pixel) + 0.5) / vec2(size);
  float depth = texelFetch(depthTexture, pixel, 0).r;
  vec4 surface = texelFetch(surfaceTexture, pixel, 0);

  outColor = vec4(0.0);

  if (depth >= 1.0 || surface.a >= maximumRoughness || texelFetch(responseTexture, pixel, 0).a == 0.0) {
    return;
  }

  vec3 normal = normalize(mat3(camera.viewMatrix) * (surface.xyz * 2.0 - 1.0));
  vec3 position = (camera.viewMatrix *
    vec4(reconstructPosition(camera.reconstructionMatrix, coordinates, depth).xyz, 1.0)).xyz;
  vec3 direction = reflect(normalize(position), normal);
  mat4 projection = camera.projectionMatrix;
  float pixelWidth = -2.0 * position.z / (float(size.y) * projection[1].y);
  float bias = max(0.001, pixelWidth * 0.85);
  vec3 origin = position + normal * bias;
  float distanceLimit = min(maximumDistance, fadeDistance);

  if (direction.z > 0.0) {
    distanceLimit = min(distanceLimit, (-camera.clipPlanes.x - origin.z) / direction.z);
  }

  if (distanceLimit <= bias) {
    return;
  }

  float previousDistance = 0.0;

  // Prefer short steps near the receiver where contact reflections start.
  for (int index = 1; index <= 64; ++index) {
    if (index > reflectionStepCount) {
      break;
    }

    float fraction = float(index) / float(reflectionStepCount);
    float distanceAlongRay = mix(bias, distanceLimit, fraction * fraction);
    vec3 point = origin + direction * distanceAlongRay;
    vec2 probe = projectReflectionPoint(point);

    if (any(lessThanEqual(probe, vec2(0.0))) || any(greaterThanEqual(probe, vec2(1.0)))) {
      break;
    }

    float surfaceDepth = reconstructDepth(textureLod(depthTexture, probe, 0.0).r, camera.clipPlanes);

    if (-point.z < surfaceDepth) {
      previousDistance = distanceAlongRay;
      continue;
    }

    // Refine the first crossing. A large residual indicates a foreground silhouette.
    float lower = previousDistance;
    float upper = distanceAlongRay;

    for (int refinement = 0; refinement < 5; ++refinement) {
      float middle = (lower + upper) * 0.5;
      vec3 candidate = origin + direction * middle;
      vec2 sampleCoordinates = projectReflectionPoint(candidate);
      float sampleDepth = reconstructDepth(textureLod(depthTexture, sampleCoordinates, 0.0).r, camera.clipPlanes);

      if (-candidate.z < sampleDepth) {
        lower = middle;
      } else {
        upper = middle;
        probe = sampleCoordinates;
        surfaceDepth = sampleDepth;
      }
    }

    float separation = -(origin.z + direction.z * upper) - surfaceDepth;
    float thickness = max(0.025, pixelWidth * 4.0) + upper * 0.025;
    vec3 hitNormal = normalize(mat3(camera.viewMatrix) * (textureLod(surfaceTexture, probe, 0.0).xyz * 2.0 - 1.0));
    vec2 border = min(probe, 1.0 - probe);
    float confidence =
      smoothstep(0.0, 0.065, min(border.x, border.y)) *
      (1.0 - smoothstep(0.7, 1.0, upper / maximumDistance)) *
      (1.0 - smoothstep(0.0, fadeDistance, upper)) *
      (1.0 - smoothstep(0.5 * thickness, thickness, separation)) *
      smoothstep(0.0, 0.15, -dot(hitNormal, direction)) *
      smoothstep(bias, 2.5 * bias, upper);

    if (confidence > 0.0) {
      vec3 radiance = textureLod(sceneTexture, probe, 0.0).rgb;
      vec3 environment = environmentSpecularStrength * sampleReflectedEnvironment(direction, surface.a);

      // The spatial filter has a limited footprint. Fade distant, broad lobes back to the prefiltered environment.
      float coneRadius = upper * surface.a * surface.a;
      float visibility = confidence / (1.0 + coneRadius * 2.0);
      vec3 correction = radiance * reflectionIntensity - environment * min(1.0, reflectionIntensity);

      outColor = vec4(correction * visibility, visibility);
    }

    break;
  }
}
