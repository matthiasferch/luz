uniform float viewFadeAmount;

in vec2 v_coordinates;
in vec3 v_normal;
in vec3 v_tangent;
in vec3 v_bitangent;
in vec4 v_cameraPosition;
in vec4 v_worldPosition;
in vec3 v_objectPosition;
in float v_clipDistance;

layout(location = 0) out vec4 outColor;
#ifdef SCREEN_REFLECTIONS
layout(location = 1) out vec4 outSurface;
layout(location = 2) out vec4 outResponse;
#endif

uniform float ambientBrightness;
uniform sampler2D environmentDiffuseTexture;
uniform float environmentDiffuseStrength;
uniform sampler2D environmentSpecularTexture;
uniform sampler2D reflectanceLookupTexture;
uniform float environmentSpecularMaximumLevelOfDetail;
uniform float environmentSpecularStrength;
uniform float environmentRotation;
uniform bool isCubeEnvironmentEnabled;
uniform samplerCube environmentDiffuseCube;
uniform samplerCube environmentSpecularCube;
uniform bool isPlanarReflectionEnabled;
uniform sampler2D planarReflectionTexture;
uniform sampler2D blurredPlanarReflectionTexture;
uniform vec2 planarReflectionViewportSize;
uniform float planarReflectionIntensity;
uniform float planarReflectionMaximumRoughness;
uniform sampler2D ambientOcclusionTexture;
uniform bool isScreenOcclusionEnabled;
uniform bool isAmbientOcclusionVisualized;

#ifdef CHARCOAL_STYLE
in vec3 v_restPosition;

uniform float grainStrength;
uniform float hatchingStrength;
uniform float hatchingAngle;

float calculateCarbonGrain(vec3 cell) {
  vec3 seed = fract(cell * vec3(0.1031, 0.1030, 0.0973));

  seed += dot(seed, seed.yzx + 33.33);

  return fract((seed.x + seed.y) * seed.z);
}

float sampleHatching(vec2 paper, float density, float lengthScale) {
  vec2 coordinate = paper * vec2(density, lengthScale);
  float column = floor(coordinate.x);
  float shift = calculateCarbonGrain(vec3(column, 8.0, 3.0));
  float along = coordinate.y + shift;
  vec2 cell = vec2(column, floor(along));
  float pressure = calculateCarbonGrain(vec3(cell, 2.0));
  float tilt = calculateCarbonGrain(vec3(cell, 5.0)) - 0.5;
  float distanceAlong = fract(along) - 0.5;
  float taper = max(0.0, 1.0 - 4.0 * distanceAlong * distanceAlong);
  float center = 0.5 + 0.44 * (shift - 0.5) + tilt * distanceAlong * 0.92;
  float distanceAcross = abs(fract(coordinate.x) - center);
  float footprint = max(0.02, 0.52 * fwidth(coordinate.x));
  float width = (0.045 + 0.15 * pressure) * taper;
  float coverage = 1.0 - smoothstep(max(0.0, width - footprint), width + footprint, distanceAcross);

  return pressure * coverage * min(1.0, width / footprint) * (1.0 - smoothstep(0.4, 0.95, footprint));
}

vec3 calculateCharcoal(vec3 baseColor, vec3 normal) {
  vec3 extent = abs(generatedCoordinateExtent);
  float size = max(max(extent.x, extent.y), max(extent.z, 1e-5));
  vec3 paper = (v_restPosition - generatedCoordinateMinimum) / size;
  vec3 surface = abs(cross(dFdx(paper), dFdy(paper)));
  float sideWeight = smoothstep(0.21, 0.79, surface.x / max(1e-10, surface.x + surface.z));
  float footprint = length(fwidth(paper));
  float grain = calculateCarbonGrain(floor(paper * 520.0));
  float powder = calculateCarbonGrain(floor(paper * 177.0));
  float detail = 1.0 - smoothstep(0.003, 0.019, footprint);
  float grainValue = grainStrength * detail * (grain + 0.39 * powder - 0.695);
  float angle = radians(hatchingAngle);
  mat2 rotation = mat2(sin(angle), cos(angle), -cos(angle), sin(angle));
  vec2 front = rotation * paper.xy;
  vec2 side = rotation * paper.zy;
  float bend = 0.0023 * sin(34.0 * paper.y + 2.8 * sin(16.0 * (paper.x + paper.z)));
  float tooth = 0.00065 * sin(151.0 * paper.y + 28.0 * paper.x);

  front.x += bend + tooth;
  side.x += bend + tooth;

  float strokes = mix(sampleHatching(front, 138.0, 8.0), sampleHatching(side, 138.0, 8.0), sideWeight);
  float cuts = mix(
    sampleHatching(vec2(front.x + front.y * 0.29, front.y), 218.0, 13.0),
    sampleHatching(vec2(side.x + side.y * 0.29, side.y), 218.0, 13.0),
    sideWeight
  );
  float scratches = sampleHatching(vec2(paper.x - 0.22 * paper.y + bend, paper.y + paper.z * 0.3), 96.0, 5.0);
  vec3 viewNormal = normalize(mat3(camera.viewMatrix) * normal);
  vec3 viewDirection = camera.projectionMatrix[3][3] > 0.5 ? vec3(0.0, 0.0, 1.0) : normalize(-v_cameraPosition.xyz);
  vec3 axis = mat3(camera.viewMatrix) * transform.modelMatrix[0].xyz;
  float direction = axis.x / max(length(axis), 1e-6);
  float light = max(0.0, dot(viewNormal, normalize(vec3(0.72 * direction, 0.69, 0.08))));
  float chalk = smoothstep(0.006, 0.038, footprint);

  // Broad strokes take over when several fine hatch lines fall within a pixel.
  float streak = mix(sampleHatching(front, 11.0, 2.5), sampleHatching(side, 11.0, 2.5), sideWeight);
  float marks = hatchingStrength * (0.13 * strokes + 0.083 * cuts + 0.04 * scratches + 1.35 * chalk * streak);
  float rub = smoothstep(-0.21, 0.42, grainValue);
  float highlight = 1.0 - clamp(abs(dot(viewNormal, viewDirection)), 0.0, 1.0);
  float rim = pow(highlight, 2.3);
  float lift = 0.17 + 0.83 * light;
  float pigment = 0.015 * grainValue + 0.007 * light + 0.006 * powder * detail * grainStrength;
  float silver = (0.4 + 0.60 * light) * (marks * (0.5 + rub) + pigment);
  float edge = lift * (rim * (0.085 + 0.31 * rub) + chalk * highlight * 0.23);

  return max(vec3(0.0), 0.077 * baseColor + vec3(0.73, 0.76, 1.0) * (silver + edge));
}
#endif

void main() {
  if (v_clipDistance < 0.0) {
    discard;
  }

  vec2 textureCoordinates = vec2(v_coordinates.x, 1.0 - v_coordinates.y);
  MaterialContext materialContext = MaterialContext(textureCoordinates, v_cameraPosition.xyz, v_worldPosition.xyz, v_objectPosition, v_normal, v_tangent, v_bitangent);
  MaterialSample materialSample = evaluateMaterial(materialContext);

  if (isMaterialAlphaMasked && materialSample.alpha < materialAlphaCutoff) {
    discard;
  }

  if (isAmbientOcclusionVisualized) {
    outColor = vec4(vec3(materialSample.occlusion), 1.0 - viewFadeAmount);

    return;
  }

#ifdef CHARCOAL_STYLE
#ifdef SCREEN_REFLECTIONS
  outSurface = vec4(0.5, 0.5, 1.0, 1.0);
  outResponse = vec4(0.0);
#endif

  outColor = vec4(calculateCharcoal(materialSample.baseColor, v_normal) + materialSample.emission, 1.0 - viewFadeAmount);

  return;
#endif

  vec3 baseColor = materialSample.baseColor;
  vec2 screenCoordinates = gl_FragCoord.xy / vec2(textureSize(ambientOcclusionTexture, 0));
  float screenVisibility = isScreenOcclusionEnabled
    ? texture(ambientOcclusionTexture, screenCoordinates).r
    : 1.0;
  float materialVisibility = clamp(materialSample.occlusion, 0.0, 1.0);
  float diffuseVisibility = materialVisibility * screenVisibility;
  vec3 base = diffuseVisibility * ambientBrightness * baseColor * materialSample.principledWeight;

  mat3 tangentBasis = luzCalculateMaterialTangentBasis(materialContext);
  vec3 worldTangent = tangentBasis[0];
  vec3 worldBitangent = tangentBasis[1];
  vec3 worldNormal = tangentBasis[2];
  float faceSign = luzCalculateMaterialFaceSign();

  worldNormal *= faceSign;
  worldBitangent *= faceSign;

  vec3 mappedNormal = materialSample.tangentNormal;

  worldNormal = normalize(mat3(worldTangent, worldBitangent, worldNormal) * mappedNormal);

  vec3 cameraViewDirection = normalize(-v_cameraPosition.xyz);
  mat3 viewRotation = mat3(camera.viewMatrix);
  mat3 inverseViewRotation = transpose(viewRotation);
  vec3 worldViewDirection = normalize(inverseViewRotation * cameraViewDirection);
  float normalViewDot = max(dot(worldNormal, worldViewDirection), 0.0);

  float metallic = materialSample.metallic;
  float roughness = calculateSpecularAntialiasingRoughness(worldNormal, clamp(materialSample.roughness, 0.04, 1.0));
  float dielectricF0 = clamp(
    calculateDielectricF0(materialSample.indexOfRefraction) * materialSample.specularLevel * 2.0,
    0.0,
    1.0
  );
  vec3 baseReflectance = mix(vec3(dielectricF0), baseColor, metallic);
  vec3 fresnel = calculateSchlickFresnel(normalViewDot, baseReflectance);
  vec3 diffuseWeight = (1.0 - fresnel) * (1.0 - metallic);

  float rotationCosine = cos(environmentRotation);
  float rotationSine = sin(environmentRotation);
  vec3 rotatedWorldNormal = vec3(
    rotationCosine * worldNormal.x - rotationSine * worldNormal.z,
    worldNormal.y,
    rotationSine * worldNormal.x + rotationCosine * worldNormal.z
  );

  float u = atan(rotatedWorldNormal.z, rotatedWorldNormal.x) / (2.0 * PI) + 0.5;
  float v = 0.5 - asin(clamp(rotatedWorldNormal.y, -1.0, 1.0)) / PI;
  vec3 environmentDiffuse = isCubeEnvironmentEnabled
    ? textureLod(environmentDiffuseCube, rotatedWorldNormal, 0.0).rgb
    : pow(texture(environmentDiffuseTexture, vec2(u, v)).rgb, vec3(2.2));

  base += diffuseVisibility * materialSample.principledWeight
    * environmentDiffuseStrength * environmentDiffuse * calculateLambertDiffuse(baseColor) * diffuseWeight;

  vec3 worldReflectionDirection = normalize(reflect(-worldViewDirection, worldNormal));
  vec3 rotatedWorldReflection = vec3(
    rotationCosine * worldReflectionDirection.x - rotationSine * worldReflectionDirection.z,
    worldReflectionDirection.y,
    rotationSine * worldReflectionDirection.x + rotationCosine * worldReflectionDirection.z
  );
  float reflectionU = atan(rotatedWorldReflection.z, rotatedWorldReflection.x) / (2.0 * PI) + 0.5;
  float reflectionV = 0.5 - asin(clamp(rotatedWorldReflection.y, -1.0, 1.0)) / PI;
  float levelOfDetail = roughness * environmentSpecularMaximumLevelOfDetail;
  vec3 prefilteredColor = isCubeEnvironmentEnabled
    ? textureLod(environmentSpecularCube, rotatedWorldReflection, levelOfDetail).rgb
    : pow(textureLod(environmentSpecularTexture, vec2(reflectionU, reflectionV), levelOfDetail).rgb, vec3(2.2));
  vec2 reflectanceLookup = texture(reflectanceLookupTexture, vec2(normalViewDot, roughness)).rg;
  vec3 specularResponse = baseReflectance * reflectanceLookup.x + reflectanceLookup.y;
  vec3 environmentSpecular = environmentSpecularStrength * prefilteredColor * specularResponse;

  if (isPlanarReflectionEnabled) {
    vec2 reflectionCoordinates = gl_FragCoord.xy / max(planarReflectionViewportSize, vec2(1.0));
    vec4 sharpReflection = texture(planarReflectionTexture, reflectionCoordinates);
    vec4 blurredReflection = texture(blurredPlanarReflectionTexture, reflectionCoordinates);
    float blurAmount = smoothstep(0.04, max(planarReflectionMaximumRoughness, 0.05), roughness);
    vec4 planarReflection = mix(sharpReflection, blurredReflection, blurAmount);
    float roughnessFade = 1.0 - smoothstep(planarReflectionMaximumRoughness, 1.0, roughness);

    // A planar capture is a high-frequency local reflection source. Rough
    // surfaces should predominantly use the prefilteredColor environment instead
    // of displaying a recognizable copy of that capture.
    float planarVisibility = pow(1.0 - roughness, 4.0);
    float reflectionWeight = clamp(
      planarReflectionIntensity * planarReflection.a * roughnessFade * planarVisibility,
      0.0,
      1.0
    );
    vec3 planarSpecular = planarReflection.rgb * specularResponse;

    environmentSpecular = mix(environmentSpecular, planarSpecular, reflectionWeight);
  }

  // Screen-space AO describes diffuse hemisphere visibility. Applying it to a
  // sharp planar reflection makes mirrors darken even though no reflected ray
  // is actually blocked. Keep material-authored specular occlusion, but leave
  // screen AO out of this term until bent-normal specular occlusion exists.
  float specularVisibility = clamp(pow(materialVisibility, 4.0) + normalViewDot - 1.0, 0.0, 1.0);

  base += materialSample.principledWeight * specularVisibility * environmentSpecular;

#ifdef SCREEN_REFLECTIONS
  vec3 reflectionNormal = worldNormal;
  float reflectionRoughness = roughness;
  vec3 response = materialSample.principledWeight * specularVisibility * specularResponse;
#endif

  for (int closureIndex = 0; closureIndex < 4; ++closureIndex) {
    if (closureIndex >= materialSample.glossyCount) {
      break;
    }

    MaterialGlossyClosure glossy = materialSample.glossy[closureIndex];

    if (glossy.weight <= 0.0) {
      continue;
    }

    vec3 glossyNormal = luzCalculateMaterialWorldNormal(materialContext, glossy.tangentNormal);
    float glossyNormalViewDot = max(dot(glossyNormal, worldViewDirection), 0.0);
    float glossyRoughness = calculateSpecularAntialiasingRoughness(
      glossyNormal,
      clamp(glossy.roughness, 0.04, 1.0)
    );
    vec3 glossyReflection = normalize(reflect(-worldViewDirection, glossyNormal));
    vec3 rotatedGlossyReflection = vec3(
      rotationCosine * glossyReflection.x - rotationSine * glossyReflection.z,
      glossyReflection.y,
      rotationSine * glossyReflection.x + rotationCosine * glossyReflection.z
    );
    float glossyLongitude = atan(rotatedGlossyReflection.z, rotatedGlossyReflection.x) / (2.0 * PI) + 0.5;
    float glossyLatitude = 0.5 - asin(clamp(rotatedGlossyReflection.y, -1.0, 1.0)) / PI;
    float glossyLevelOfDetail = glossyRoughness * environmentSpecularMaximumLevelOfDetail;
    vec3 glossyPrefiltered = isCubeEnvironmentEnabled
      ? textureLod(environmentSpecularCube, rotatedGlossyReflection, glossyLevelOfDetail).rgb
      : pow(textureLod(environmentSpecularTexture, vec2(glossyLongitude, glossyLatitude), glossyLevelOfDetail).rgb, vec3(2.2));
    vec2 glossyReflectanceLookup = texture(reflectanceLookupTexture, vec2(glossyNormalViewDot, glossyRoughness)).rg;
    vec3 glossyResponse = clamp(glossy.color, 0.0, 1.0) * glossyReflectanceLookup.x + glossyReflectanceLookup.y;
    vec3 glossyEnvironmentLighting = environmentSpecularStrength * glossyPrefiltered * glossyResponse;

    if (isPlanarReflectionEnabled) {
      vec2 reflectionCoordinates = gl_FragCoord.xy / max(planarReflectionViewportSize, vec2(1.0));
      vec4 sharpReflection = texture(planarReflectionTexture, reflectionCoordinates);
      vec4 blurredReflection = texture(blurredPlanarReflectionTexture, reflectionCoordinates);
      float blurAmount = smoothstep(0.04, max(planarReflectionMaximumRoughness, 0.05), glossyRoughness);
      vec4 planarReflection = mix(sharpReflection, blurredReflection, blurAmount);
      float roughnessFade = 1.0 - smoothstep(planarReflectionMaximumRoughness, 1.0, glossyRoughness);
      float planarVisibility = pow(1.0 - glossyRoughness, 4.0);
      float reflectionWeight = clamp(
        planarReflectionIntensity * planarReflection.a * roughnessFade * planarVisibility,
        0.0,
        1.0
      );

      glossyEnvironmentLighting = mix(glossyEnvironmentLighting, planarReflection.rgb * glossyResponse, reflectionWeight);
    }

    float glossyVisibility = clamp(
      pow(materialVisibility, 4.0) + glossyNormalViewDot - 1.0,
      0.0,
      1.0
    );

    base += glossy.weight * glossyVisibility * glossyEnvironmentLighting;

#ifdef SCREEN_REFLECTIONS
    vec3 glossyContribution = glossy.weight * glossyVisibility * glossyResponse;

    // Trace the dominant specular lobe once, including glossy-only materials.
    if (dot(glossyContribution, vec3(1.0)) > dot(response, vec3(1.0))) {
      response = glossyContribution;
      reflectionNormal = glossyNormal;
      reflectionRoughness = glossyRoughness;
    }
#endif
  }

#ifdef SCREEN_REFLECTIONS
  outSurface = vec4(reflectionNormal * 0.5 + 0.5, reflectionRoughness);
  outResponse = isPlanarReflectionEnabled ? vec4(0.0) : vec4(sqrt(max(response, vec3(0.0))), 1.0);
#endif

  vec3 emissive = materialSample.emission;

  outColor = vec4(base + emissive, 1.0 - viewFadeAmount);
}
