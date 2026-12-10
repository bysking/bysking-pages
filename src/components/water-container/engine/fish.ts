/**
 * 鱼群：位置/朝向在 CPU 上算，身体用 2D canvas 画进一张透明图层。
 *
 * 为什么不用 WebGL 画鱼：鱼身是「沿着一条轨迹的渐细条带 + 鳍」，用 2D canvas 的
 * 圆弧/三角形十几行就画完，而 WebGL 要为它单独写一套顶点着色器 + instancing，
 * 还得多维护一个 program。画进 2D canvas 之后当纹理喂给水面 shader，鱼就同时获得
 * 了折射和暗影（见 water-shader.ts），视觉上一点都不亏。
 *
 * 绘制约定（水面 shader 依赖它）：
 * - 只画鱼本身，背景保持透明；
 * - alpha 表示鱼覆盖的程度，rgb 是鱼身颜色。
 *
 * 行为（对应需求「鼠标触碰鱼儿会躲避」）：
 * - 平时慢速游荡 + 避开边界；
 * - 指针靠近时朝背离方向转，同时短时提速（boost）—— 躲得要「看得见」，
 *   只转向不加速会像鱼在原地打转。
 */

import { clamp, damp, seeded, wrapAngle } from '../../../lib/math'

interface Fish {
  x: number
  y: number
  angle: number
  /** 受惊冲刺倍率，指数回落到 1 */
  boost: number
  speed: number
  len: number
  phase: number
  seed: number
  white: boolean
}

/** 鱼身色板：锦鲤橙 + 白 + 一条朱红，暗色容器里也够亮 */
const ORANGE = '238,106,33'
const WHITE = '242,238,230'
const RED = '210,70,48'

/** 身体分段数：12 段已经看不出折线，再多只是多几次 canvas 路径点 */
const BODY_SEGMENTS = 12

export interface FishFlockOptions {
  /** 视口尺寸（CSS px），鱼只在这个范围内活动 */
  width: number
  height: number
  /** 鱼的数量；不传按面积估算 */
  count?: number
  /** 需要让开的区域（内容/正文所在矩形，CSS px）：鱼绕着它游 */
  calm?: { x: number; y: number; w: number; h: number }
  seed?: number
}

export class FishFlock {
  private fishes: Fish[] = []
  private width = 1
  private height = 1
  private pointer = { x: -1e4, y: -1e4, active: false }
  private calm: { x: number; y: number; w: number; h: number } | null = null
  /**
   * 显式指定的数量。为 null 时按容器面积算 —— 但**每次 resize 都要重算**：
   * 构造时容器还没量到尺寸（1×1），只算一次会把数量永久锁在最小值。
   */
  private explicitCount: number | null = null
  /**
   * 长期复用的伪随机源。不能每次 fill 都重新 seeded(seed)：那样补出来的鱼会和
   * 第一批位置完全重合（同一个种子 → 同一串随机数），叠在一起看成一条。
   */
  private rand: () => number
  private seed: number

  constructor(opts: FishFlockOptions) {
    this.explicitCount = opts.count ?? null
    this.seed = opts.seed ?? 1337
    this.rand = seeded(this.seed)
    this.resize(opts.width, opts.height, opts.calm, opts.count)
  }

  /** 尺寸变化：鱼按比例挪过去，否则一改窗口大小就全挤在左上角 */
  resize(
    width: number,
    height: number,
    calm?: { x: number; y: number; w: number; h: number },
    count?: number,
  ): void {
    const prevW = Math.max(1, this.width)
    const prevH = Math.max(1, this.height)
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    this.calm = calm ?? null
    if (count !== undefined) this.explicitCount = count

    for (const f of this.fishes) {
      f.x *= this.width / prevW
      f.y *= this.height / prevH
    }
    // 数量跟着面积走（或按显式指定补齐/裁掉），补新鱼时保留已有的，不整池重洗
    this.fill(this.explicitCount ?? fishCount(this.width, this.height), this.fishes.length > 0)
  }

  private fill(count: number, keepExisting: boolean): void {
    const rand = this.rand
    const target = Math.max(0, Math.round(count))
    if (keepExisting) {
      this.fishes.length = Math.min(this.fishes.length, target)
    } else {
      this.fishes.length = 0
    }
    while (this.fishes.length < target) {
      const i = this.fishes.length
      // 鱼长按容器短边缩放：小卡片上 40px 的鱼就够大了，大容器要更长才不像虾米
      const scale = clamp(Math.min(this.width, this.height) / 420, 0.75, 1.6)
      const len = (44 + rand() * 34) * scale
      const fish: Fish = {
        x: rand() * this.width,
        y: rand() * this.height,
        angle: rand() * Math.PI * 2,
        boost: 1,
        speed: 16 + rand() * 14,
        len,
        phase: rand() * Math.PI * 2,
        seed: rand() * 10,
        // 每 3 条里有 1 条白鱼：一片纯橙在深色水里反而糊成一团
        white: i % 3 === 1,
      }
      this.fishes.push(fish)
    }
  }

  /**
   * 每条鱼的位置（只读用途：引擎拿它在鱼身上丢水滴）。
   * 返回内部数组，别保存、别改。
   */
  get heads(): { x: number; y: number }[] {
    return this.fishes
  }

  /** 指针位置（CSS px）。active=false 时鱼会忘记指针，回到正常游荡 */
  setPointer(x: number, y: number, active: boolean): void {
    this.pointer.x = x
    this.pointer.y = y
    this.pointer.active = active
  }

  update(dt: number, time: number): void {
    // 躲避半径：随容器宽度缩放，但夹在合理区间，手机上不至于一碰就全跑光
    const fleeRadius = clamp(this.width * 0.22, 90, 220)
    const margin = 40

    for (const f of this.fishes) {
      // 1) 漫游：一个慢速正弦当游向偏好，再叠转向惯性，看起来像在「逛」
      const wander = Math.sin(time * 0.6 + f.phase) * 0.75
      let steer = wander * 0.8

      // 2) 让开内容区：越靠近越用力被顶开（不是硬边界，鱼会贴着边缘游过）
      if (this.calm) {
        const c = this.calm
        const cx = c.x + c.w / 2
        const cy = c.y + c.h / 2
        const dx = (f.x - cx) / Math.max(1, c.w / 2)
        const dy = (f.y - cy) / Math.max(1, c.h / 2)
        const ellipse = Math.hypot(dx, dy)
        if (ellipse < 1.25) {
          steer += wrapAngle(Math.atan2(f.y - cy, f.x - cx) - f.angle) * 3.0 * (1.25 - ellipse)
        }
      }

      // 3) 躲避边界：往回顶
      if (
        f.x < margin ||
        f.x > this.width - margin ||
        f.y < margin ||
        f.y > this.height - margin
      ) {
        const toCenter = Math.atan2(this.height / 2 - f.y, this.width / 2 - f.x)
        steer += wrapAngle(toCenter - f.angle) * 2.4
      }

      // 4) 躲指针：需求里的「鼠标触碰鱼儿会躲避」
      if (this.pointer.active) {
        const dx = f.x - this.pointer.x
        const dy = f.y - this.pointer.y
        const dist = Math.hypot(dx, dy)
        if (dist < fleeRadius && dist > 0.001) {
          // 越近躲得越急（三次方让远处只是轻微偏一下，近处是急转）
          const force = 1 - dist / fleeRadius
          steer += wrapAngle(Math.atan2(dy, dx) - f.angle) * 6.0 * force * force
          f.boost = Math.max(f.boost, 1 + 2.2 * force)
        }
      }

      f.angle += steer * dt
      f.boost = damp(f.boost, 1, 1.4, dt)
      const v = f.speed * f.boost
      f.x += Math.cos(f.angle) * v * dt
      f.y += Math.sin(f.angle) * v * dt
    }
  }

  /**
   * 把鱼画进 2D canvas（尺寸 = 容器 CSS px × dpr 的变换由调用方 apply）。
   * 每帧整层清空重画：鱼的数量个位数，2D canvas 这点工作量远低于一次 WebGL blit。
   */
  draw(ctx: CanvasRenderingContext2D, time: number): void {
    for (const f of this.fishes) this.drawOne(ctx, f, time)
  }

  private drawOne(ctx: CanvasRenderingContext2D, f: Fish, time: number): void {
    const n = BODY_SEGMENTS
    const body = f.white ? WHITE : ORANGE
    const patch = f.white ? RED : WHITE
    // 摆尾：频率跟着 boost 走，游得快甩得快；phase 让每条鱼的节奏错开
    const phase = time * (6 + f.boost * 3) + f.seed
    const flap = Math.sin(phase) * 0.5

    // ---- 脊线：解析式摆动，不用记录历史位置 ----
    //
    // 沿身体参数 t∈[0,1]（0 = 吻部，1 = 尾柄）取点，横向偏移是「波沿身体传播」：
    //   offset(t) = amplitude * t^1.6 * sin(phase - t * waveLength)
    // t^1.6 让头部几乎笔直、尾巴甩得最开（真鱼就是这样）；相位的 -t*waveLength
    // 让波峰从前往后跑，于是身体看起来是在摆动而不是整条平移。
    //
    // 为什么不记录轨迹：轨迹要求「按弧长重采样」，容器在挂载瞬间尺寸是 1×1，
    // 早期采到的点间距只有几 px，一旦容器变大就会拉成一条几百 px 的怪影。
    // 解析式没有历史状态，尺寸怎么变都不会错。
    const pts: number[][] = []
    const nx: number[] = []
    const ny: number[] = []
    const half: number[] = []
    const cos = Math.cos(f.angle)
    const sin = Math.sin(f.angle)
    const waveLength = 3.4

    for (let i = 0; i < n; i++) {
      const t = i / (n - 1)
      const along = (0.5 - t) * f.len // 从吻部(-len/2)到尾柄(+len/2)
      const side =
        Math.sin(phase - t * waveLength) * f.len * 0.17 * Math.pow(t, 1.6)
      // 局部坐标 → 世界坐标（鱼头朝 +along 方向）
      const x = f.x + cos * along - sin * side
      const y = f.y + sin * along + cos * side
      pts.push([x, y])

      // 切线用相邻采样点的差分估，法线随之而来
      const tPrev = Math.max(0, t - 1 / (n - 1))
      const tNext = Math.min(1, t + 1 / (n - 1))
      const dAlong = (tPrev - tNext) * f.len
      const dSide =
        Math.sin(phase - tNext * waveLength) * f.len * 0.17 * Math.pow(tNext, 1.6) -
        Math.sin(phase - tPrev * waveLength) * f.len * 0.17 * Math.pow(tPrev, 1.6)
      const tx = cos * dAlong - sin * dSide
      const ty = sin * dAlong + cos * dSide
      const len = Math.hypot(tx, ty) || 1
      nx.push(-ty / len)
      ny.push(tx / len)
      // 宽度剖面：吻部收细、中段最胖、尾柄收细。0.19 是「半宽 / 体长」，
      // 锦鲤的实际比例大约 0.16~0.22 —— 太细会看不出是鱼，太胖就成鳊鱼了
      half.push(f.len * 0.19 * Math.sin(Math.PI * Math.min(1, t * 0.88 + 0.14)))
    }
    // 尾部两节再压细，接上扇形尾鳍
    half[n - 1] *= 0.3
    half[n - 2] *= 0.5

    // ---- 尾鳍：从尾柄往后散开的扇形，按 flap 摆动 ----
    const tail = pts[n - 1]
    const neck = pts[n - 2]
    const ta = Math.atan2(tail[1] - neck[1], tail[0] - neck[0])
    const tailLen = f.len * 0.42
    const spread = 0.62 + flap * 0.22
    ctx.fillStyle = `rgba(${body},0.62)`
    ctx.beginPath()
    ctx.moveTo(tail[0], tail[1])
    ctx.lineTo(
      tail[0] + Math.cos(ta + spread) * tailLen,
      tail[1] + Math.sin(ta + spread) * tailLen,
    )
    ctx.quadraticCurveTo(
      tail[0] + Math.cos(ta + flap * 0.3) * tailLen * 0.45,
      tail[1] + Math.sin(ta + flap * 0.3) * tailLen * 0.45,
      tail[0] + Math.cos(ta - spread) * tailLen,
      tail[1] + Math.sin(ta - spread) * tailLen,
    )
    ctx.closePath()
    ctx.fill()

    // ---- 胸鳍：前段两侧，和尾鳍相位错开 ----
    const finAt = Math.min(n - 1, 3)
    const finWag = Math.sin(time * 6 + f.seed * 2) * 0.3
    ctx.fillStyle = `rgba(${body},0.5)`
    for (const side of [1, -1]) {
      const cx = pts[finAt][0]
      const cy = pts[finAt][1]
      ctx.beginPath()
      ctx.ellipse(
        cx + nx[finAt] * side * f.len * 0.09,
        cy + ny[finAt] * side * f.len * 0.09,
        f.len * 0.13,
        f.len * 0.05,
        Math.atan2(ny[finAt] * side, nx[finAt] * side) + finWag * side,
        0,
        Math.PI * 2,
      )
      ctx.fill()
    }

    // ---- 身体：沿脊线向两侧张开一条闭合多边形（比堆圆点干净得多）----
    ctx.beginPath()
    for (let i = 0; i < n; i++) {
      const x = pts[i][0] + nx[i] * half[i]
      const y = pts[i][1] + ny[i] * half[i]
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    for (let i = n - 1; i >= 0; i--) {
      ctx.lineTo(pts[i][0] - nx[i] * half[i], pts[i][1] - ny[i] * half[i])
    }
    ctx.closePath()
    ctx.fillStyle = `rgba(${body},0.95)`
    ctx.fill()

    // ---- 锦鲤斑纹：沿脊线的几块椭圆，用 clip 收在身体轮廓内 ----
    ctx.save()
    ctx.clip()
    ctx.fillStyle = `rgba(${patch},0.9)`
    for (let i = 2; i < n - 2; i++) {
      const phase = Math.sin(i * 1.35 + f.seed * 2.3)
      if (phase < 0.1) continue
      ctx.beginPath()
      ctx.ellipse(
        pts[i][0],
        pts[i][1],
        half[i] * (0.5 + 0.4 * phase),
        half[i] * 0.85,
        Math.atan2(ny[i], nx[i]),
        0,
        Math.PI * 2,
      )
      ctx.fill()
    }
    // ---- 背脊高光：沿身体上缘一条细亮线，给扁平形状一点体积感 ----
    ctx.strokeStyle = 'rgba(255,255,255,0.28)'
    ctx.lineWidth = Math.max(1, f.len * 0.028)
    ctx.beginPath()
    for (let i = 1; i < n - 2; i++) {
      const x = pts[i][0] + nx[i] * half[i] * 0.55
      const y = pts[i][1] + ny[i] * half[i] * 0.55
      if (i === 1) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
    ctx.restore()
  }
}

/** 鱼的数量：按容器面积估，小卡片少几条，大容器多几条才热闹 */
export function fishCount(width: number, height: number): number {
  const area = Math.max(1, width * height)
  return Math.round(clamp(area / 55000, 2, 8))
}
