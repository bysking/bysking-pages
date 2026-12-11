/**
 * 水面 shader（一个 uUseScene 分支同时服务两种模式）。
 *
 * 和 src/fx/layers/water.ts 的根本区别：那边是「加光覆盖层」，只能往页面上叠光；
 * 这里的 live 模式是「水底 + 水」的合成层，水底就是容器里的真实内容
 * （html-in-canvas 取到的像素），所以可以做真的折射位移、暗部、鱼影。
 *
 * 三个输入纹理：
 * - uScene：水下的东西（容器内容，live 模式才有）；
 * - uKoi：鱼层（一张 2D canvas，只画鱼），单独一张是为了让鱼也能被折射、且在
 *   水底留下暗影 —— 鱼于是看起来在水面之下、内容之上，而不是贴在屏幕上；
 * - uHeight：高度场，GPU 上涟漪模拟结果的量化副本（R 通道，128 = 静止水面）。
 *   用中心差分求梯度当法线：梯度既用来偏移采样坐标（折射），也用来算高光。
 *
 * 输出约定（和仓库里的 fx 层一致）：fallback 模式只输出「光」，alpha 恒为 1，
 * 由 CSS 的 mix-blend-mode:screen 叠加到页面上，因此黑像素等于透明、不会压暗正文。
 */

export const WATER_FRAGMENT = /* glsl */ `
precision highp float;

varying vec2 vUv;

uniform sampler2D uScene;
uniform sampler2D uKoi;
uniform sampler2D uHeight;
uniform sampler2D uDecor;

uniform vec2  uTexel;      // 1 / 高度场尺寸
uniform float uTime;
uniform float uAspect;
uniform float uUseScene;   // 1 = live 合成模式，0 = 只输出光的降级模式
uniform float uRefract;    // 折射强度
uniform float uCaustic;    // 焦散强度
uniform float uSpecular;   // 高光强度
uniform float uCrest;      // 波峰亮边强度（降级模式下涟漪主要靠它可见）
uniform float uTint;       // 水体染色强度
uniform vec3  uWaterTint;
uniform vec4  uHover;      // xy = 指针位置(uv)，z = 是否在容器内，w = 最近移动的强度

const float TAU = 6.2831853;

/**
 * 经典 demoscene 焦散：迭代偏移坐标 + 1/length 累加，得到网状亮线。
 *
 * mod(...) - 250. 这个偏移不能省：迭代后 i 会被推到 -250 附近，除以 sin/cos 后
 * 分母极大、1/length 才接近 0，整个式子才落在「c≈1 → 1.17-c^1.4 → 0 附近」的区间。
 * 直接拿未偏移的坐标算会得到 caustic≈0，看起来就是「什么都没画」。
 */
float caustic(vec2 p, float t) {
  vec2 i = p;
  float c = 1.0;
  const float inten = 0.005;
  for (int n = 0; n < 4; n++) {
    float tt = t * (1.0 - (3.5 / float(n + 1)));
    i = p + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
    c += 1.0 / length(vec2(
      p.x / (sin(i.x + tt) / inten),
      p.y / (cos(i.y + tt) / inten)
    ));
  }
  c /= 4.0;
  c = 1.17 - pow(c, 1.4);
  // 8 次方把网线收窄（不然是一片白雾），2.2 的增益把它从「肉眼看不到的 0.02」
  // 抬到能当水下光斑用的量级 —— 和 src/fx/layers/water.ts 里的取值保持一致。
  return pow(abs(c), 8.0) * 2.2;
}

void main() {
  vec2 uv = vUv;

  // ---- 高度场 → 梯度（中心差分）----
  // 高度场是低分辨率（长边 ~200），这里的梯度天然是「平滑的大起伏」，
  // 正好是水波该有的形状，不会像逐像素噪声那样碎。
  float hl = texture2D(uHeight, uv - vec2(uTexel.x, 0.0)).r;
  float hr = texture2D(uHeight, uv + vec2(uTexel.x, 0.0)).r;
  float hd = texture2D(uHeight, uv - vec2(0.0, uTexel.y)).r;
  float hu = texture2D(uHeight, uv + vec2(0.0, uTexel.y)).r;
  float hc = texture2D(uHeight, uv).r;
  // 128/255 = 静止水面，减掉它才得到「相对静水的位移」
  vec2 g = vec2(hr - hl, hu - hd) * 2.0;
  float lift = (hc - 0.50196) * 2.0;

  vec2 off = g * uRefract;
  vec2 ruv = clamp(uv + off, vec2(0.0005), vec2(0.9995));

  // ---- 水面的光（两种模式共用）----
  // 焦散用 ruv（已带折射偏移）算，于是水波过处焦散也跟着流动。
  vec2 cp = mod(vec2(ruv.x * uAspect, ruv.y) * TAU * 1.6, TAU) - 250.0;
  float cs = caustic(cp, uTime * 0.45);

  vec3 light = cs * uCaustic * vec3(0.62, 1.0, 0.9);
  // 波峰亮边：降级模式下没有折射可看，涟漪全靠它（和 fx 层里的环形高光是同一个思路）
  light += max(lift, 0.0) * uCrest * vec3(0.72, 0.95, 1.0);

  // 高光：波面法线对齐视线时才出现，是「水在动」最强的暗示
  vec3 n = normalize(vec3(-g * 10.0, 1.0));
  vec3 L = normalize(vec3(-0.4, 0.55, 1.0));
  float spec = pow(max(dot(reflect(-L, n), vec3(0.0, 0.0, 1.0)), 0.0), 70.0);
  light += spec * uSpecular * vec3(1.0);

  // 指针光斑：鼠标在容器内时水面上有一团跟着走的柔光（离开后自动淡掉）
  float hdist = length((uv - uHover.xy) * vec2(uAspect, 1.0));
  light += uHover.z * uHover.w * exp(-hdist * 14.0) * 0.10 * vec3(0.8, 1.0, 0.95);

  // ---- 鱼 ----
  // koi 层用 alpha 表示覆盖、rgb 表示鱼身颜色（见 fish.ts 的绘制约定）。
  vec4 koi = texture2D(uKoi, clamp(ruv + off * 1.6, vec2(0.0), vec2(1.0)));
  // ---- 景物（月亮 / 萤火虫 / 荷叶）----
  // decor 层同样 alpha = 覆盖。它压在鱼**之上**：荷叶浮在水面，月亮是最远的背景，
  // 但都用同一张层（见 scenery.ts 的绘制顺序）。
  // 折射偏移给得比鱼小：荷叶是大块色块，偏得多了边缘会出现彩边。
  vec4 decor = texture2D(uDecor, clamp(ruv + off * 0.8, vec2(0.0), vec2(1.0)));

  vec3 col;
  if (uUseScene > 0.5) {
    // ===== live：内容是真的水底，做折射 + 色散 =====
    // RGB 三通道各自偏移一点点：廉价的「水下色散」，比统一偏移更像水。
    col = vec3(
      texture2D(uScene, clamp(ruv + off * 0.2, vec2(0.0), vec2(1.0))).r,
      texture2D(uScene, ruv).g,
      texture2D(uScene, clamp(ruv - off * 0.2, vec2(0.0), vec2(1.0))).b
    );

    // 鱼在水底投下的暗影：按反方向偏一点采样 alpha，鱼就有了离底的厚度
    float shadow = texture2D(uKoi, clamp(ruv + vec2(-0.006, 0.012), vec2(0.0), vec2(1.0))).a;
    col *= 1.0 - shadow * 0.34;
    col = mix(col, koi.rgb, koi.a * 0.92);

    // 荷叶/月亮也投一点影子下去，让它们看起来是浮在水面上而不是印在屏幕上
    float dshadow = texture2D(uDecor, clamp(ruv + vec2(-0.008, 0.014), vec2(0.0), vec2(1.0))).a;
    col *= 1.0 - dshadow * 0.18;

    // 水体染色：越靠下越深，白天只是淡淡一层
    float depth = smoothstep(0.0, 1.0, uv.y);
    vec3 tint = uWaterTint * (0.10 + 0.30 * depth) * uTint;
    col = col * (1.0 - tint) + tint * (0.35 + 0.65 * col);

    // 景物压在鱼和水色之上，并且**加色**而不是覆盖。
    //
    // 用 mix 覆盖会有两个问题：月亮是柔和的渐变圆盘，中心 alpha 高、边缘低，
    // mix 之后月亮会变成「被水体染色吃掉一半」的暗团；荷叶 كذلك会被染成脏绿。
    // 这些元素本质都是「发光体/亮面」，加色才符合物理（也不会被 tint 压暗）。
    // decor.a 仍然参与加权，所以半透明边缘不会硬切。
    col += decor.rgb * decor.a * 0.9;

    // 四周压暗：看起来像池壁，也避免水色在容器边框上被硬切
    float vig = smoothstep(1.18, 0.25, length((uv - 0.5) * vec2(uAspect, 1.0)));
    col *= mix(0.72, 1.0, vig);

    col += light * mix(0.55, 1.0, vig);
  } else {
    // ===== fallback：只输出光，靠 CSS screen 混合叠在正文上 =====
    // 鱼在这里只能是「浮在水面的亮色块」（和 src/fx/layers/fish.ts 一样），
    // 不做暗影也不做水体染色 —— 任何底色都会把正文洗掉。
    col = light * (1.0 - koi.a * 0.45) + koi.rgb * koi.a;
    // 景物同样只能加光。月亮/荷叶是暖色亮块，在 screen 下正好只提亮不压暗，
    // 所以这里不需要像 live 分支那样考虑「别盖住正文」。
    col += decor.rgb * decor.a * 0.75;
  }

  gl_FragColor = vec4(col, 1.0);
}
`
