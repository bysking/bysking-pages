/**
 * 水面参数配置。
 *
 * 设计原则：
 * 1. **只有一份默认值**。以前这些数字散落在 pond.ts 的 render/updateRipples 里，
 *    改一个观感要在三处对齐（live / fallback / 各种事件），很容易只改一处。
 * 2. **一律做范围校验**。配置会来自 props / 控制台 / 调参面板，`steps: 100` 或
 *    `damping: 2` 会让波动方程直接发散（整片水炸成白噪），所以每项都 clamp。
 * 3. **部分覆盖**。使用者只写想改的那几项，其余走默认值 —— 传 `{ ripple: { damping: 0.99 } }`
 *    不该把 refract 之类重置掉。
 *
 * 单位约定：`ripple.radius` / `*Strength` 是相对量（0.2~3 / 0~200），不是像素；
 * 高度场的半径单位是「格」，shader 里的折射是 uv。这样同一套配置在 300px 的卡片
 * 和 1200px 的 hero 上看起来是同一片水。
 */

export interface WaterRippleConfig {
  /** 阻尼 0.8~0.999：越大波纹活得越久、扩散越远 */
  damping: number
  /** 每帧推进的子步数 1~4：越大波传得越快（1 明显偏慢，2 是默认手感） */
  steps: number
  /** 高度场长边格数 64~400：越大涟漪越细腻，CPU 成本约按平方增长 */
  resolution: number
  /** 水滴半径倍率 0.2~3 */
  radius: number
  /** 指针划动激起的水波强度 0~200 */
  dragStrength: number
  /** 点击激起的水波强度 0~200 */
  tapStrength: number
}

export interface WaterLookConfig {
  /** 折射强度 0~0.6（uv 单位）：0 = 水面不扭曲水底 */
  refract: number
  /** 焦散（水下光网）强度 0~1.5 */
  caustic: number
  /** 高光强度 0~2 */
  specular: number
  /** 波峰亮边强度 0~2（fallback 模式下涟漪主要靠它可见） */
  crest: number
  /** 水体染色强度 0~1.5 */
  tint: number
  /** 水体颜色，覆盖 CSS 变量 --wc-tint。支持 '#286b66' / 'rgb(40 107 102)' */
  tintColor?: string
  /** 渲染 dpr 上限 1~3：低端设备调 1.25 能省一半像素 */
  dpr: number
  /** 视觉时间流速 0~2：0 = 完全静止（波纹仍会扩散，只是不推进动画时钟） */
  motion: number
}

export interface WaterAmbientConfig {
  /** 自动丢水滴的间隔区间（秒） */
  interval: readonly [number, number]
  /** 自动水滴的强度 0~120 */
  strength: number
}

export interface WaterConfig {
  ripple: WaterRippleConfig
  look: WaterLookConfig
  ambient: WaterAmbientConfig
}

/** 使用者传入的配置：每一项都可省，只覆盖想改的 */
export interface WaterConfigInput {
  ripple?: Partial<WaterRippleConfig>
  look?: Partial<WaterLookConfig>
  ambient?: Partial<WaterAmbientConfig>
}

/**
 * 涟漪与自动水滴的默认值（与模式无关）。
 *
 * 这几个数是从调参页里磨出来的：damping 0.987 让一次点击的水环在 2s 内衰减干净；
 * steps 2 是「波速看起来自然」的最小值，1 步明显拖沓；resolution 200 在 880×420 上
 * 一帧两次 step 只要 0.11ms，再往上乘就没收益了。
 */
export const DEFAULT_RIPPLE: WaterRippleConfig = {
  damping: 0.987,
  steps: 2,
  resolution: 200,
  radius: 1,
  dragStrength: 34,
  tapStrength: 55,
}

export const DEFAULT_AMBIENT: WaterAmbientConfig = {
  interval: [2.2, 5.6],
  strength: 20,
}

/**
 * 观感默认值分模式。
 *
 * 原因：fallback 只能「加光」，没有真实水底可比对，折射要更用力、焦散要更亮才看得见；
 * live 有水底和暗部，同一组数值会过曝。使用者显式传的值在两种模式下都生效（绝对值），
 * 所以想统一观感就直接传数。
 */
const LOOK_LIVE: WaterLookConfig = {
  refract: 0.16,
  caustic: 0.2,
  specular: 0.45,
  crest: 0.2,
  tint: 0.85,
  dpr: 2,
  motion: 1,
}

const LOOK_FALLBACK: WaterLookConfig = {
  refract: 0.22,
  caustic: 0.32,
  specular: 0.65,
  crest: 0.55,
  tint: 0.3,
  dpr: 2,
  motion: 1,
}

export type PondMode = 'live' | 'fallback'

/** 取有限数字，否则回退；随后 clamp 到区间 —— 配置来自外部，必须挡住 NaN / 越界 */
function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return n < min ? min : n > max ? max : n
}

function pair(
  value: unknown,
  fallback: readonly [number, number],
  min: number,
  max: number,
): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return [fallback[0], fallback[1]]
  const a = num(value[0], fallback[0], min, max)
  const b = num(value[1], fallback[1], min, max)
  // 反过来传也接受：区间永远是 [小, 大]
  return a <= b ? [a, b] : [b, a]
}

/** 把 ripple 的输入（可能只含几项、可能含脏值）落成完整配置 */
export function resolveRipple(input?: Partial<WaterRippleConfig>): WaterRippleConfig {
  return {
    damping: num(input?.damping, DEFAULT_RIPPLE.damping, 0.8, 0.999),
    // 子步数必须是正整数：0 或小数没有意义，>4 只是白烧 CPU
    steps: Math.round(num(input?.steps, DEFAULT_RIPPLE.steps, 1, 4)),
    // 低于 64 格连一个像样的波峰都放不下，高于 400 单帧成本开始明显
    resolution: Math.round(num(input?.resolution, DEFAULT_RIPPLE.resolution, 64, 400)),
    radius: num(input?.radius, DEFAULT_RIPPLE.radius, 0.2, 3),
    dragStrength: num(input?.dragStrength, DEFAULT_RIPPLE.dragStrength, 0, 200),
    tapStrength: num(input?.tapStrength, DEFAULT_RIPPLE.tapStrength, 0, 200),
  }
}

export function resolveAmbient(input?: Partial<WaterAmbientConfig>): WaterAmbientConfig {
  return {
    interval: pair(input?.interval, DEFAULT_AMBIENT.interval, 0.2, 30),
    strength: num(input?.strength, DEFAULT_AMBIENT.strength, 0, 120),
  }
}

/** 观感按模式取默认值，再用使用者的值覆盖 */
export function resolveLook(
  mode: PondMode,
  input?: Partial<WaterLookConfig>,
): WaterLookConfig {
  const base = mode === 'live' ? LOOK_LIVE : LOOK_FALLBACK
  const tintColor =
    typeof input?.tintColor === 'string' && input.tintColor.trim()
      ? input.tintColor
      : base.tintColor
  return {
    refract: num(input?.refract, base.refract, 0, 0.6),
    caustic: num(input?.caustic, base.caustic, 0, 1.5),
    specular: num(input?.specular, base.specular, 0, 2),
    crest: num(input?.crest, base.crest, 0, 2),
    tint: num(input?.tint, base.tint, 0, 1.5),
    tintColor,
    dpr: num(input?.dpr, base.dpr, 1, 3),
    motion: num(input?.motion, base.motion, 0, 2),
  }
}

/** 一份完整配置（把输入的每一项都落成确定值） */
export function resolveWaterConfig(
  mode: PondMode,
  input?: WaterConfigInput,
): WaterConfig {
  return {
    ripple: resolveRipple(input?.ripple),
    look: resolveLook(mode, input?.look),
    ambient: resolveAmbient(input?.ambient),
  }
}

/**
 * 把「补丁」叠到当前配置上。
 *
 * 注意基底是**已解析**的配置而不是原始输入：这样连续两次 patch
 * （先 `{damping: 0.99}` 再 `{steps: 3}`）能累积，符合"运行期调参"的直觉。
 */
export function patchWaterConfig(
  current: WaterConfig,
  mode: PondMode,
  patch?: WaterConfigInput,
): WaterConfig {
  if (!patch) return current
  return {
    ripple: resolveRipple({ ...current.ripple, ...patch.ripple }),
    look: resolveLook(mode, { ...current.look, ...patch.look }),
    ambient: resolveAmbient({ ...current.ambient, ...patch.ambient }),
  }
}
