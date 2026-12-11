/**
 * 池子的景物层：月亮、萤火虫、荷叶。
 *
 * 和 fish.ts 一样画进一张透明 2D canvas，再作为纹理喂给水面 shader —— 于是它们
 * 自动获得水波折射、鱼影同款的水下质感，不需要为每个元素单独写 shader。
 *
 * 三个元素的「深度」不同，靠绘制顺序 + 各自的亮度表达：
 * - 荷叶：浮在水面，压在最上面（alpha 最实），位置随机但避开中心；
 * - 月亮：在远处的水底/天光里，画成柔和的圆盘 + 光晕，不做硬边；
 * - 萤火虫：会呼吸、会漂移的小光点，是唯一每帧都动的东西。
 *
 * 绘制约定（和 fish.ts 一致，水面 shader 依赖它）：
 * - 背景保持透明，rgb 是颜色、alpha 是覆盖程度。
 */

import { seeded } from '../../../lib/math'

/** 一片荷叶 */
interface Lily {
  x: number
  y: number
  /** 半径 */
  r: number
  /** 缺口朝向（荷叶是圆的，但有个开口） */
  notch: number
  /** 缓慢起伏的相位，让它们不是死板的静态圆 */
  phase: number
  /** 色相微扰：有的偏黄绿、有的偏冷绿 */
  hue: number
  /**
   * 被戳之后的滑行速度（CSS px/s）。非零时位置每帧更新，指数衰减到静止。
   *
   * 荷叶没有「目标位置」——它就是被推了一下然后自己停下。这样连点几下会连续
   * 滑，而不是瞬移到某个新坐标。
   */
  vx: number
  vy: number
  /** 被推时附加的自转速度（rad/s），同样衰减 */
  spin: number
}

/** 一只萤火虫 */
interface Fly {
  /** 活动中心 */
  cx: number
  cy: number
  /** 漂移幅度 */
  rx: number
  ry: number
  /** 漂移速度与相位 */
  speed: number
  phase: number
  /** 呼吸相位（亮度闪烁） */
  blink: number
  /** 个体大小 */
  size: number
}

export class PondScenery {
  private width = 1
  private height = 1
  private rand: () => number
  private lilies: Lily[] = []
  private flies: Fly[] = []
  /** 月亮在画布上的位置与半径，随尺寸重算 */
  private moon = { x: 0, y: 0, r: 0 }

  constructor(seed = 20260101) {
    this.rand = seeded(seed)
    this.resize(1, 1)
  }

  /**
   * 尺寸变化：重排荷叶/萤火虫的位置。
   *
   * 位置是按**归一化坐标**生成后乘尺寸的，所以和容器大小无关 —— 否则容器
   * 一变大，荷叶就全挤在左上角（这是 fish.ts 里踩过的同一个坑）。
   */
  resize(width: number, height: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)

    // 月亮固定在右上角：构图上有「光源在岸上」的感觉，随机的话每次刷新都不一样，
    // 观感反而像 bug。半径按短边缩放并夹住范围。
    const r = Math.max(18, Math.min(this.width, this.height) * 0.085)
    this.moon = { x: this.width * 0.82, y: this.height * 0.16, r }

    // 荷叶：数量按面积估，最多 7 片。避开月亮那一块（不然叶子糊在月亮上）
    const count = Math.round(Math.max(2, Math.min(7, (this.width * this.height) / 62000)))
    this.lilies = []
    for (let i = 0; i < count; i++) {
      const spot = this.pickLilySpot()
      this.lilies.push({
        x: spot.x,
        y: spot.y,
        // 叶子半径按短边缩放：小容器上不能出现一片占满池子的叶
        r: Math.max(10, Math.min(this.width, this.height) * (0.07 + this.rand() * 0.055)),
        notch: this.rand() * Math.PI * 2,
        phase: this.rand() * Math.PI * 2,
        hue: this.rand(),
        vx: 0,
        vy: 0,
        spin: 0,
      })
    }

    // 萤火虫：数量与面积相关，夹在 5~14 之间
    const flyCount = Math.round(Math.max(5, Math.min(14, (this.width * this.height) / 26000)))
    this.flies = []
    for (let i = 0; i < flyCount; i++) {
      this.flies.push({
        cx: this.rand() * this.width,
        cy: this.rand() * this.height,
        rx: 12 + this.rand() * 34,
        ry: 8 + this.rand() * 26,
        speed: 0.18 + this.rand() * 0.45,
        phase: this.rand() * Math.PI * 2,
        blink: this.rand() * Math.PI * 2,
        size: 0.9 + this.rand() * 1.4,
      })
    }
  }

  /**
   * 给一片荷叶找位置：随机铺满，但避开月亮圆盘与中心区域。
   * 中心留给文字/内容，叶子糊在中间会干扰阅读。
   */
  private pickLilySpot(): { x: number; y: number } {
    let best = { x: this.width / 2, y: this.height / 2 }
    for (let attempt = 0; attempt < 16; attempt++) {
      const x = this.width * (0.08 + this.rand() * 0.84)
      const y = this.height * (0.12 + this.rand() * 0.8)
      best = { x, y }
      // 离月亮太近就重试
      const dm = Math.hypot(x - this.moon.x, y - this.moon.y)
      if (dm < this.moon.r * 2.4) continue
      // 中心椭圆范围内也让开（内容区大致在中间）
      const cx = (x - this.width / 2) / (this.width * 0.26)
      const cy = (y - this.height / 2) / (this.height * 0.24)
      if (Math.hypot(cx, cy) < 1) continue
      // 不和已有叶子重叠太多
      if (this.lilies.some((l) => Math.hypot(l.x - x, l.y - y) < l.r * 1.5)) continue
      return best
    }
    return best
  }

  /** 荷叶的只读快照（调试用：位置/半径/速度） */
  get lilySnapshot(): readonly { x: number; y: number; r: number; vx: number; vy: number }[] {
    return this.lilies
  }

  /**
   * 戳一下荷叶：命中就让这片叶子顺着力方向滑开。
   *
   * 返回命中的叶子下标（没命中返回 -1），引擎据此决定水花大小 ——
   * 点中叶子时水花要小一点，否则和点水面的反馈分不出来。
   *
   * 为什么不是「换个随机位置」：瞬移会让点击看起来像 bug（叶子凭空消失又出现），
   * 而且违背「它是一张浮在水上的叶子」的直觉。给它一个速度然后让它自己滑停，
   * 手感是连续的，连点会累加。
   */
  poke(x: number, y: number): number {
    for (let i = this.lilies.length - 1; i >= 0; i--) {
      const l = this.lilies[i]
      const dx = l.x - x
      const dy = l.y - y
      const dist = Math.hypot(dx, dy)
      // 命中半径用叶子自身的半径：点叶子边缘也该有反应
      if (dist > l.r) continue
      // 正好点在圆心时没有方向，随机抛一个，避免除零后速度变成 NaN
      const a = dist > 0.5 ? Math.atan2(dy, dx) : this.rand() * Math.PI * 2
      // 越靠边缘推得越猛（力臂大），中心点一下只是轻轻挪开
      const leverage = 0.45 + 0.55 * Math.min(1, dist / l.r)
      const kick = 150 * leverage
      l.vx += Math.cos(a) * kick
      l.vy += Math.sin(a) * kick
      // 顺手给它一点自转，看起来像被水波带歪了
      l.spin += (this.rand() - 0.5) * 2.4
      return i
    }
    return -1
  }

  /**
   * 推进荷叶的滑行（每帧调用）。
   *
   * 用指数阻尼而不是线性减速：线性减速会在归零那一帧突然静止，而指数衰减是
   * 永远在变慢 —— 观感上才像水里的阻力。
   */
  update(dt: number): void {
    if (dt <= 0) return
    for (const l of this.lilies) {
      if (l.vx === 0 && l.vy === 0 && l.spin === 0) continue
      l.x += l.vx * dt
      l.y += l.vy * dt
      l.notch += l.spin * dt

      // 池壁：撞到边界就停住（荷叶不该滑出水面）
      const margin = l.r * 0.55
      if (l.x < margin) {
        l.x = margin
        l.vx = Math.abs(l.vx) * 0.35
      } else if (l.x > this.width - margin) {
        l.x = this.width - margin
        l.vx = -Math.abs(l.vx) * 0.35
      }
      if (l.y < margin) {
        l.y = margin
        l.vy = Math.abs(l.vy) * 0.35
      } else if (l.y > this.height - margin) {
        l.y = this.height - margin
        l.vy = -Math.abs(l.vy) * 0.35
      }

      // 阻尼：lambda 越大停得越快。2.6 让一次点击滑出约 1/2 个叶子直径
      const decay = Math.exp(-2.6 * dt)
      l.vx *= decay
      l.vy *= decay
      l.spin *= decay

      // 速度小到看不出来就归零，免得永远在跑积分
      if (Math.hypot(l.vx, l.vy) < 1.5) {
        l.vx = 0
        l.vy = 0
      }
      if (Math.abs(l.spin) < 0.02) l.spin = 0
    }
  }

  /**
   * 每帧重画整层。
   *
   * 顺序：月亮（最远）→ 萤火虫 → 荷叶（最上）。canvas 后画的盖前面的，
   * 所以顺序就是深度。
   */
  draw(ctx: CanvasRenderingContext2D, time: number): void {
    this.drawMoon(ctx, time)
    this.drawFlies(ctx, time)
    this.drawLilies(ctx, time)
  }

  /** 月亮：柔和圆盘 + 两层光晕，边缘不能硬（硬边会被水波折射拉开成锯齿） */
  private drawMoon(ctx: CanvasRenderingContext2D, time: number): void {
    const { x, y, r } = this.moon
    if (r < 1) return

    // 光晕：从月心向外渐隐，半径给到 4 倍
    const halo = ctx.createRadialGradient(x, y, r * 0.6, x, y, r * 4)
    halo.addColorStop(0, 'rgba(255, 246, 214, 0.30)')
    halo.addColorStop(0.45, 'rgba(226, 232, 210, 0.10)')
    halo.addColorStop(1, 'rgba(200, 220, 235, 0)')
    ctx.fillStyle = halo
    ctx.beginPath()
    ctx.arc(x, y, r * 4, 0, Math.PI * 2)
    ctx.fill()

    // 月盘：极淡的呼吸，别闪得太明显
    const breathe = 0.92 + Math.sin(time * 0.35) * 0.04
    const disk = ctx.createRadialGradient(x - r * 0.25, y - r * 0.25, 0, x, y, r)
    disk.addColorStop(0, `rgba(255, 253, 240, ${0.96 * breathe})`)
    disk.addColorStop(0.7, `rgba(250, 244, 216, ${0.9 * breathe})`)
    disk.addColorStop(1, `rgba(240, 232, 196, ${0.55 * breathe})`)
    ctx.fillStyle = disk
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fill()

    // 环形山：几块暗斑，位置固定（用角度+距离的确定性公式，不用随机数，
    // 免得每帧都在跳）。alpha 很低，只提供一点质感。
    ctx.fillStyle = 'rgba(206, 200, 172, 0.22)'
    for (let i = 0; i < 5; i++) {
      const a = i * 2.4
      const d = r * (0.18 + (i % 3) * 0.2)
      const cr = r * (0.1 + (i % 2) * 0.08)
      ctx.beginPath()
      ctx.arc(x + Math.cos(a) * d, y + Math.sin(a) * d, cr, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  /** 萤火虫：按各自的相位漂移 + 呼吸闪烁，叠加一层柔光 */
  private drawFlies(ctx: CanvasRenderingContext2D, time: number): void {
    for (const f of this.flies) {
      // 漂移用两条不同频率的正弦，轨迹就不会是一个死板的椭圆
      const t = time * f.speed + f.phase
      const x = f.cx + Math.cos(t) * f.rx + Math.sin(t * 1.7) * f.rx * 0.25
      const y = f.cy + Math.sin(t * 0.83) * f.ry + Math.cos(t * 2.1) * f.ry * 0.2
      // 呼吸：0~1，偶尔暗下去再亮起来
      const pulse = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(time * 2.1 + f.blink))
      const r = f.size * 2.6
      if (x < -r || x > this.width + r || y < -r || y > this.height + r) continue

      // 外层柔光
      const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 3.2)
      glow.addColorStop(0, `rgba(226, 255, 170, ${0.30 * pulse})`)
      glow.addColorStop(0.45, `rgba(196, 246, 128, ${0.10 * pulse})`)
      glow.addColorStop(1, 'rgba(170, 230, 110, 0)')
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(x, y, r * 3.2, 0, Math.PI * 2)
      ctx.fill()

      // 核心亮点
      ctx.fillStyle = `rgba(240, 255, 206, ${0.9 * pulse})`
      ctx.beginPath()
      ctx.arc(x, y, f.size, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  /** 荷叶：一个带缺口的圆 + 浅色叶脉，随水波极缓地上下浮动 */
  private drawLilies(ctx: CanvasRenderingContext2D, time: number): void {
    for (const l of this.lilies) {
      // 起伏极小（±1.5%），它是浮在水面的，不该像船一样晃。
      // 被戳之后滑行的位移已经写进 l.x/l.y（见 update），这里只加这一点浮动。
      const bob = Math.sin(time * 0.6 + l.phase) * l.r * 0.015
      const wobble = Math.sin(time * 0.45 + l.phase) * 0.06
      const x = l.x
      const y = l.y + bob

      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(l.notch + wobble)

      // 叶子本体：从缺口处起笔，绕一圈回来，形成「咬了一口的圆」
      const gap = 0.42 // 缺口张角
      const body = l.hue > 0.5 ? '86, 132, 82' : '96, 138, 90'
      ctx.beginPath()
      ctx.arc(0, 0, l.r, gap, Math.PI * 2 - gap)
      ctx.closePath()
      const leaf = ctx.createRadialGradient(0, 0, l.r * 0.1, 0, 0, l.r)
      leaf.addColorStop(0, `rgba(${body}, 0.86)`)
      leaf.addColorStop(0.75, `rgba(${body}, 0.78)`)
      leaf.addColorStop(1, `rgba(58, 96, 66, 0.62)`)
      ctx.fillStyle = leaf
      ctx.fill()

      // 叶脉：几条从中心放射的细线，给扁平色块一点结构
      ctx.strokeStyle = `rgba(168, 206, 150, 0.30)`
      ctx.lineWidth = Math.max(0.6, l.r * 0.035)
      for (let i = 1; i <= 7; i++) {
        const a = gap + ((Math.PI * 2 - gap * 2) * i) / 8
        ctx.beginPath()
        ctx.moveTo(Math.cos(a) * l.r * 0.12, Math.sin(a) * l.r * 0.12)
        ctx.lineTo(Math.cos(a) * l.r * 0.92, Math.sin(a) * l.r * 0.92)
        ctx.stroke()
      }

      // 中心一点暖色（叶柄的痕迹）
      ctx.fillStyle = 'rgba(206, 226, 160, 0.35)'
      ctx.beginPath()
      ctx.arc(0, 0, l.r * 0.1, 0, Math.PI * 2)
      ctx.fill()

      ctx.restore()
    }
  }
}
