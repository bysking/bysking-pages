/**
 * 涟漪高度场：CPU 侧的波动方程。
 *
 * 用的是「离散波动方程 + 阻尼」的经典写法：
 *   next = (left + right + up + down) / 2 - prev, 再乘阻尼
 * 两个缓冲区交替，一个存当前帧、一个存上一帧，于是波会自己往外跑、自己衰减，
 * 不需要维护「一圈圈环」的列表（src/fx/ripples.ts 那种做法只能画固定形状的环，
 * 而这里的波会互相干涉、碰到池壁反弹 —— 是真正的水面）。
 *
 * 为什么放在 CPU 而不是 GPU：GPU 上要做 ping-pong framebuffer，在 WebGL1 上还得
 * 处理浮点纹理扩展，代码量和兼容风险都翻倍；这块网格长边只有 ~200，一帧几万次
 * 浮点乘加，实测 1ms 以内，够用。省下的复杂度全给了 shader。
 */

export class RippleField {
  readonly width: number
  readonly height: number
  /** 量化后的高度场，直接喂给 texImage2D：128 = 静止 */
  readonly bytes: Uint8Array

  private cur: Float32Array
  private prev: Float32Array

  constructor(width: number, height: number) {
    this.width = Math.max(8, width)
    this.height = Math.max(8, height)
    const n = this.width * this.height
    this.cur = new Float32Array(n)
    this.prev = new Float32Array(n)
    this.bytes = new Uint8Array(n).fill(128)
  }

  /**
   * 在 (x, y)（归一化 0..1）丢一颗水滴。
   * radius 单位是网格格数，amplitude 是抬升/压低的高度（正 = 涌起）。
   */
  drop(x: number, y: number, radius: number, amplitude: number): void {
    const gx = x * this.width
    const gy = y * this.height
    const r = Math.max(1, radius)
    const r2 = r * r

    const minY = Math.max(1, Math.floor(gy - r))
    const maxY = Math.min(this.height - 2, Math.ceil(gy + r))
    const minX = Math.max(1, Math.floor(gx - r))
    const maxX = Math.min(this.width - 2, Math.ceil(gx + r))

    for (let yy = minY; yy <= maxY; yy++) {
      const dy = yy - gy
      const row = yy * this.width
      for (let xx = minX; xx <= maxX; xx++) {
        const dx = xx - gx
        const d2 = dx * dx + dy * dy
        if (d2 > r2) continue
        // 余弦钟形：中心和边缘之间是平滑过渡，直接画方块会在水面上留下一个方坑
        const falloff = 0.5 + 0.5 * Math.cos((d2 / r2) * Math.PI)
        this.cur[row + xx] += amplitude * falloff
      }
    }
  }

  /**
   * 推进一帧。steps 是子步数：波动方程的稳定性和网格分辨率相关，
   * 每帧算 2 次能让波速看起来自然，算 1 次则明显偏慢。
   */
  step(damping = 0.986, steps = 2): void {
    const { width: w, height: h } = this
    let cur = this.cur
    let prev = this.prev

    for (let s = 0; s < steps; s++) {
      for (let y = 1; y < h - 1; y++) {
        const row = y * w
        for (let x = 1; x < w - 1; x++) {
          const i = row + x
          const avg = (cur[i - 1] + cur[i + 1] + cur[i - w] + cur[i + w]) * 0.5
          // 边界（第 0 / 最后一行一列）永远保持 0：闭合成池壁，波撞上会反弹
          prev[i] = (avg - prev[i]) * damping
        }
      }
      const tmp = cur
      cur = prev
      prev = tmp
    }

    this.cur = cur
    this.prev = prev
    this.quantize()
  }

  /** 高度 → 无符号字节（128 = 静止），shader 只需要相对值 */
  private quantize(): void {
    const { cur, bytes } = this
    for (let i = 0; i < cur.length; i++) {
      // 128 让静止水面落在中间，波峰能到 255、波谷能到 0，正负都能表达；
      // 1.5 是把「一格水波」放大到可见的取值范围（和参考实现的量化一致）
      const v = cur[i] * 1.5 + 128.5
      bytes[i] = v < 0 ? 0 : v > 255 ? 255 : v
    }
  }

  /** 清空（重建尺寸时用） */
  reset(): void {
    this.cur.fill(0)
    this.prev.fill(0)
    this.bytes.fill(128)
  }
}

/**
 * 网格尺寸：长边固定，短边按容器比例算。
 *
 * 固定长边而不是固定总格数：小容器（手机上的卡片）也能有足够波长，
 * 而大容器不会因为格数暴涨拖慢 CPU。
 */
export function rippleGridSize(width: number, height: number, longSide = 200): { w: number; h: number } {
  const aspect = Math.max(0.2, Math.min(5, width / Math.max(1, height)))
  if (aspect >= 1) {
    return { w: longSide, h: Math.max(24, Math.round(longSide / aspect)) }
  }
  return { w: Math.max(24, Math.round(longSide * aspect)), h: longSide }
}
