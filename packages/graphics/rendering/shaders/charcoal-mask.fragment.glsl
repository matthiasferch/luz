uniform highp sampler2D sceneDepth;
uniform vec4 maskTransform;

void main() {
  vec2 pixel = (gl_FragCoord.xy + maskTransform.xy) / maskTransform.zw;
  float visibleDepth = texelFetch(sceneDepth, ivec2(pixel), 0).r;

  // Reject hidden source fragments before the contour can extend beyond an occluder.
  if (gl_FragCoord.z > visibleDepth + 0.0000005) {
    discard;
  }
}
