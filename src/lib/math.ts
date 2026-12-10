/**
 * 与框架/渲染库无关的小工具。
 *
 * 单独放这里的原因：`src/fx/utils.ts` 顶部 import 了 three，组件
 * （src/components/water-container）如果从那里拿数学函数，就会把 224KB gzip 的
 * three 拖进组件所在的 chunk。数学函数不依赖任何渲染库，所以拆出来共用。
 */

export const clamp = (v: number, min = 0, max = 1): number =>
  v < min ? min : v > max ? max : v

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t

/** 与帧率无关的指数逼近：lambda 越大跟得越紧（不会像 lerp(a,b,dt) 那样快机器更快） */
export const damp = (a: number, b: number, lambda: number, dt: number): number =>
  lerp(a, b, 1 - Math.exp(-lambda * dt))

/** 固定种子的伪随机：保证每次刷新鱼/石子的初始位置都一样，方便调视觉 */
export function seeded(seed: number): () => number {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}

/** 把角度规整到 [-PI, PI]，转向时用来选最近的一侧 */
export function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a))
}
