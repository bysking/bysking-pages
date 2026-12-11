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
  /** 正在追的饲料 id；-1 = 没在吃 */
  target: number
  /** 出生时的体长，用来判断「长大了几倍」（爆掉的门槛按它算） */
  spawnLen: number
  /** 本帧已判定爆掉：主循环在遍历结束后统一移除（遍历中 splice 会打乱下标） */
  burst: boolean
  /**
   * 冲刺剩余秒数。>0 时鱼沿 `f.angle` 直线冲，**完全忽略转向与漫游**。
   *
   * 为什么单开一条通道而不是「临时加速度」：靠转向力/倍速去做，位移量会被转向、
   * 边界、漫游力搅在一起，每次点都不一样；按位移量摊成时间曲线才可控。
   */
  dashT: number
  /** 本次冲刺要走的总路程（通常 = len，贴墙时会被裁短） */
  dashLen: number
  /**
   * 摆尾相位（弧度）。**必须增量累加，不能写成 `time * flap`**。
   *
   * `time * flap` 在频率变化时会让相位瞬间跳变：点击瞬间 flap 从 4.2 冲到 ~9，
   * 乘上已经跑了很久的 `time`，相位一下子跳几十弧度 —— 鱼身立刻被甩到摆尾周期的
   * 另一个位置。那一帧看起来就是「开始移动时快速抽搐一下」。
   * 改成每帧 `phase += flap * dt`，频率怎么变都只是波形走得快慢，相位连续。
   */
  wave: number
  /** 实际用来画摆尾的频率，平滑跟随目标和 boost */
  flap: number
}

/** 鱼身色板：锦鲤橙 + 白 + 一条朱红，暗色容器里也够亮 */
const ORANGE = '238,106,33'
const WHITE = '242,238,230'
const RED = '210,70,48'

/** 身体分段数：12 段已经看不出折线，再多只是多几次 canvas 路径点 */
const BODY_SEGMENTS = 12

/**
 * 转向速率上限（rad/s）。
 *
 * 指针按住鱼身上时，避让力每帧都把方向往「背离指针」掰到满，而鱼的前进速度远小于
 * 它转头的速度 —— 于是它绕着指针疯狂打转，看起来就是原地高速左右抽搐。限幅之后
 * 变成「慢慢调头游走」，这才是鱼该有的动作。
 */
const MAX_TURN = 2.6
/**
 * 最小转弯半径（相对体长）。**这是「抽搐」的真正根因所在**。
 *
 * 角速度必须受「游速」约束：半径 = v / ω。把 ω 写死成常量时，鱼在慢速游动
 * （~30px/s）下每秒能转 2.6 rad，转弯半径只有 ~11px —— 远小于一个身位，
 * 于是它绕着指针原地打圈，看起来就是在抖。
 *
 * 现在把角速度上限压到「半径不小于 0.9 个体长」，速度越快才允许转得越快。
 * 副作用是鱼拐弯更慢、更像鱼了。
 */
const TURN_RADIUS = 0.9
/** 转向平滑的逼近速度：越小越肉 */
const TURN_EASE = 9
/** 摆尾基础频率；boost 只做很小的加成，受惊时不该变成抽搐 */
const FLAP_BASE = 4.2
const FLAP_BOOST = 1.5
/** 鱼的进食判定半径系数（相对体长） */
const EAT_REACH = 0.42
/**
 * 闻到饲料的半径系数（相对容器尺寸）。
 *
 * 关键：**鱼眼里只有它已经锁定的那颗**。不设"闻到"半径的话，远处的饲料也会被
 * 立刻锁上，于是最近的鱼反而可能被更近的另一条先抢走、或者因为 `claimedBy`
 * 跳过而选到很远的，看起来就是「离得近的鱼没看见饲料」。
 * 有味道半径之后：近的先冲向最近的，远的继续逛，符合直觉。
 */
const SMELL = 0.55
/** 吃掉一颗饲料后体长乘以这个系数（1.09 ≈ 吃 8 颗翻倍）；**不设上限，可以一直长大** */
const GROW_PER_FOOD = 1.09
/**
 * 体长长到出生时的这么多倍，鱼就爆掉、变成饲料。
 *
 * 用「相对出生体长」而不是绝对像素：大鱼生下来就大，若按绝对体长算，容器一大就
 * 一下炸；按倍率算，每条鱼的「寿命」都是自己吃出来的。
 */
const BURST_GROWTH = 10
/** 爆掉后散成几颗饲料 */
const BURST_FOODS = 4
/**
 * 点击鱼后那一段「窜」的时长（秒）。
 *
 * 这个值同时决定两件事：减速**看得出看不出**（0.22s 太短，视觉上是「瞬间位移 + 硬停」），
 * 以及峰值速度有多快（位移固定为一个身位，时间越短冲得越猛）。0.55s 是两者的折中：
 * 峰值约为巡游速度的 5 倍，减速过程能看清。
 */
const DASH_TIME = 0.55
/**
 * 冲刺的峰值速度由「一个身位」反解出来，不是常量。
 *
 * 曲线 speed(u) = cruise + (peak - cruise)·u² 在 T 上的积分等于身长：
 *   len = cruise·T + (peak - cruise)·T/3
 *   ⇒ peak = cruise + 3·(len - cruise·T) / T
 *
 * 这样「点一下窜一个身位」是精确的，同时又保留了可见的减速段。写成固定倍速的话
 * 位移会随每条鱼随机的 `speed` 漂移，同一次点击在不同鱼身上长短不一。
 */
function dashPeak(cruise: number, len: number): number {
  return cruise + (3 * (len - cruise * DASH_TIME)) / DASH_TIME
}
/** 点击命中半径系数（相对体长）：鱼画得比较胖，用体长的一半多一点才点得准 */
const HIT_REACH = 0.75

/** 一颗饲料：位置 + 剩余寿命（没被吃掉就慢慢化开） */
export interface FishFood {
  /**
   * 稳定 id。**不能拿数组下标当身份**：被吃掉的饲料会从池子里删掉，
   * 后面所有下标整体前移，鱼手里的目标就会指到另一颗饲料上（越吃越乱）。
   */
  id: number
  x: number
  y: number
  /** 剩余寿命（秒），归零自动消失 */
  life: number
  /** 每颗的相位种子，让下沉的摆动和明暗错开 */
  seed: number
}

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
  /**
   * 本次挂载的随机种子：保证每次刷新（每次挂载）鱼的位置都不一样。
   * 默认不用固定值 —— 固定种子会让每次进页面鱼都长在同一个地方。
   */
  private seed: number
  /**
   * 饲料池：由引擎每帧写进来（位置由引擎维护），鱼只读。
   *
   * 用引用而不是拷贝：鱼群和引擎一帧内要对同一份数组做「谁吃掉了哪颗」，
   * 拷贝就会各说各话，一颗饲料可能被两条鱼同时判定吃掉。
   */
  private foods: readonly FishFood[] | null = null
  /** 本帧被吃掉的饲料 id，引擎读走之后清空 */
  private eaten: number[] = []
  /**
   * 本帧爆掉的鱼：位置 + 散成几颗饲料 + 当时的身长。
   * 引擎据它在原地生成饲料、并丢一朵大水花。
   */
  private bursts: { x: number; y: number; foods: number; len: number }[] = []
  /** 本帧新生成的鱼（引擎拿去在入水处丢水滴） */
  private spawns: { x: number; y: number }[] = []

  constructor(opts: FishFlockOptions) {
    this.explicitCount = opts.count ?? null
    // 每次挂载都换一个种子：同一个种子意味着每次刷新鱼的位置、大小、花色的序列
    // 完全一样（本来就是「固定种子」的目的），而用户看到的是「每次都在同一个
    // 地方」，所以播种值本身要带一点时间/随机成分。
    this.seed = opts.seed ?? (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0
    this.rand = seeded(this.seed)
    this.resize(opts.width, opts.height, opts.calm, opts.count)
  }

  /**
   * 取走本帧新生成的鱼（引擎据此在新鱼入水处丢一颗小水滴）。
   * 读完即清空。
   */
  takeSpawns(): { x: number; y: number }[] {
    const out = this.spawns
    this.spawns = []
    return out
  }

  /**
   * 换一批鱼：位置全部随机重排，然后按当前尺寸重新补数量。
   * 只换位置和种子，不改数量（调用方给的方向是「重排」，不是「增删」）。
   */
  respawn(): void {
    this.rand = seeded((Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0)
    this.fishes.length = 0
    this.fill(this.explicitCount ?? fishCount(this.width, this.height), false)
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
    const target = Math.max(0, Math.round(count))
    if (keepExisting) {
      this.fishes.length = Math.min(this.fishes.length, target)
    } else {
      this.fishes.length = 0
    }
    let dropped = 0
    while (this.fishes.length < target) {
      const fish = this.makeFish(this.fishes.length)
      if (!fish) break
      this.fishes.push(fish)
      this.spawns.push({ x: fish.x, y: fish.y })
      dropped++
      // 兜底：极端参数下别在这里转不出去
      if (dropped > 64) break
    }
  }

  /**
   * 造一条鱼。`index` 只用来决定花色（每 3 条一条白鱼）。
   * 返回 null 表示尺寸还没量到（容器 1×1），调用方跳过即可。
   */
  private makeFish(index: number): Fish | null {
    if (this.width < 8 || this.height < 8) return null
    const rand = this.rand
    // 鱼长按容器短边缩放：小卡片上 40px 的鱼就够大了，大容器要更长才不像虾米
    const scale = clamp(Math.min(this.width, this.height) / 420, 0.75, 1.6)
    const len = (44 + rand() * 34) * scale
    const spot = this.pickSpawnSpot(len)
    // 朝向随机，但出生点太贴边时朝池心游：否则一入水就撞墙，看起来像被弹回来
    const towardCenter = Math.atan2(this.height / 2 - spot.y, this.width / 2 - spot.x)
    const angle =
      spot.atEdge > 0.55 ? towardCenter + (rand() - 0.5) * 1.2 : rand() * Math.PI * 2
    return {
      x: spot.x,
      y: spot.y,
      angle,
      boost: 1,
      speed: 16 + rand() * 14,
      len,
      phase: rand() * Math.PI * 2,
      seed: rand() * 10,
      // 每 3 条里有 1 条白鱼：一片纯橙在深色水里反而糊成一团
      white: index % 3 === 1,
      target: -1,
      spawnLen: len,
      burst: false,
      dashT: 0,
      dashLen: len,
      wave: rand() * Math.PI * 2,
      flap: FLAP_BASE,
    }
  }

  /**
   * 选一个出生点：随机铺满整个池子，并且避开已有鱼的身边。
   *
   * 纯随机撒点在小容器里会撞车（两条鱼叠在一起看成一条），所以做几次重试，
   * 都失败就退回第一次的结果 —— 位置随机比「一定不重叠」更重要。
   *
   * 边距必须按**当前尺寸**夹住：构造时容器还是 1×1（量不到尺寸），
   * 若这里用固定 28px 边距，鱼会落在 x≈28，之后 resize 按比例放大
   * （×880）就成了 x≈24640 —— 鱼直接从池子里飞出去。
   */
  private pickSpawnSpot(len: number): { x: number; y: number; atEdge: number } {
    const rand = this.rand
    const wantPad = Math.max(28, len * 0.6)
    const padX = Math.min(wantPad, this.width * 0.25)
    const padY = Math.min(wantPad, this.height * 0.25)
    const minGap = len * 0.75
    let best: { x: number; y: number; atEdge: number } | null = null
    for (let attempt = 0; attempt < 8; attempt++) {
      const x = clamp(padX + rand() * Math.max(0, this.width - padX * 2), 0, this.width)
      const y = clamp(padY + rand() * Math.max(0, this.height - padY * 2), 0, this.height)
      // 0 = 池心，1 = 贴到边距线上：只用来决定初始朝向
      const atEdge = Math.max(
        Math.abs(x - this.width / 2) / Math.max(1e-3, this.width / 2 - padX),
        Math.abs(y - this.height / 2) / Math.max(1e-3, this.height / 2 - padY),
      )
      const spot = { x, y, atEdge: clamp(atEdge) }
      if (!best) best = spot
      const crowded = this.fishes.some((f) => Math.hypot(f.x - x, f.y - y) < minGap)
      if (!crowded) return spot
    }
    return best ?? { x: this.width / 2, y: this.height / 2, atEdge: 0 }
  }

  /**
   * 接上饲料池（引擎每帧调用）。传 null 断开，鱼立刻回到自由游动。
   *
   * 只存引用，不拷贝：见字段上的说明。
   */
  setFoods(foods: readonly FishFood[] | null): void {
    this.foods = foods
  }

  /** 取走本帧被吃掉的饲料 id（引擎据此从池子里删掉它们） */
  takeEaten(): number[] {
    const out = this.eaten
    this.eaten = []
    return out
  }

  /**
   * 取走本帧爆掉的鱼（引擎据此在原地撒饲料、丢水花）。
   * 读完即清空。
   */
  takeBursts(): { x: number; y: number; foods: number; len: number }[] {
    const out = this.bursts
    this.bursts = []
    return out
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
      // 0) 挑一颗饲料去追。追击优先级高于漫游，但低于躲指针 ——
      //    人把指针按在鱼身上时它是真的被吓走的，这符合直觉。
      this.pickFood(f)

      // 1) 漫游：一个慢速正弦当游向偏好，再叠转向惯性，看起来像在「逛」
      const wander = Math.sin(time * 0.6 + f.phase) * 0.75
      // 追食时压掉漫游：否则「逛」的摆动会和冲刺抢方向，看起来像在犹豫
      const roaming = f.target >= 0 ? 0.12 : 1
      let steer = wander * 0.8 * roaming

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

      // 4) 躲指针：「鼠标靠近鱼儿会躲避」。
      //
      //    这里是「抽搐」的根因，改过两轮：
      //    - 最初 steer ×= 6.0，指针贴在鱼身上时每帧把方向掰满，绕着指针原地打转；
      //    - 后来限幅到 MAX_TURN，但因为没和速度挂钩，转弯半径还是只有 ~11px
      //      （远小于一个身位），于是从「高速打转」变成「原地小幅抖动」。
      //
      //    现在的做法：力先扣掉一个死区（指针刚好压在身上时不至于让 force≈1 顶满），
      //    再用 TURN_RADIUS 把角速度绑死在游速上 —— 转弯半径不小于 0.9 个体长，
      //    鱼只能画出一条平滑的弧线绕开，物理上不可能原地抖。
      if (this.pointer.active) {
        const dx = f.x - this.pointer.x
        const dy = f.y - this.pointer.y
        const dist = Math.hypot(dx, dy)
        if (dist < fleeRadius) {
          // 死区：离得越近，力反而收敛到一个上限而不是持续顶满
          const force = clamp(1 - dist / fleeRadius, 0, 1)
          const push = force * force * (dist < f.len * 0.6 ? 0.55 : 1)
          steer += wrapAngle(Math.atan2(dy, dx) - f.angle) * 3.0 * push
          f.boost = Math.max(f.boost, 1 + 1.2 * push)
        }
      }

      // 5) 冲向饲料：目标点会随水流慢慢下沉，鱼每帧重新对准，看起来是真在追。
      //    注意这里要按 **id 查**，不能拿 f.target 当数组下标用 —— id 是只增不减的
      //    计数器，跟下标早就对不上了（这曾导致鱼锁定了目标却查不到坐标，
      //    表现为「饲料就在旁边，鱼却没反应」）。
      const food = f.target >= 0 ? this.findFood(f.target) : undefined
      if (food) {
        const dx = food.x - f.x
        const dy = food.y - f.y
        const dist = Math.hypot(dx, dy)
        if (dist < Math.max(6, f.len * EAT_REACH)) {
          // 到嘴：吃掉、长大，然后继续往前游。
          // **刻意不停顿**：以前这里有个 `chew` 计时，把速度压到 18% 让鱼「在嚼」。
          // 但鱼身的摆尾幅度和速度无关，速度一压就变成「原地猛烈扭动、几乎不位移」
          // —— 看起来就是停下发抖。现在吃完直接保持当前速度游开，接着去找下一颗。
          if (!this.eaten.includes(f.target)) this.eaten.push(f.target)
          f.target = -1
          // 无限长大：不封顶、不回落到初始体长。吃多少长多少。
          f.len *= GROW_PER_FOOD
          // 长到出生体长的 BURST_GROWTH 倍就爆掉，散成一堆饲料（见下方的清理）
          if (f.len >= f.spawnLen * BURST_GROWTH) {
            this.bursts.push({
              x: f.x,
              y: f.y,
              foods: BURST_FOODS,
              len: f.len,
            })
            f.burst = true
          }
          // 不重置 boost：进食本来就是加速冲刺，重置会让吃完瞬间明显一顿
        } else {
          const want = Math.atan2(dy, dx)
          // 距离越近转得越准：远时只是大致朝那边，近了才精确对准
          const aim = clamp(1.6 - dist / 200, 0.5, 1.6)
          steer += wrapAngle(want - f.angle) * aim
          f.boost = Math.max(f.boost, clamp(1.5 + 120 / Math.max(60, dist), 1.5, 2.6))
        }
      }

      // 6) 冲刺（点击鱼触发）：沿原朝向冲出一个身位，速度**从峰值平滑衰减到巡游速度**。
      //    这一步短路掉上面所有转向——不再算 steer、不叠漫游，否则位移会被掺进去变弯。
      //
      //    为什么不是匀速位移：匀速跑完 DASH_TIME 再切回游动速度，观感是「瞬间平移
      //    一段然后硬停」——位置的一阶导在结尾突变。这里用一条带偏移的二次曲线：
      //
      //      u = 剩余比例（1 → 0）
      //      speed(u) = cruise + (DASH_SPEED - cruise) · u²
      //      位移(u) = ∫ speed dt，在 T 上的总量正好 = f.len
      //
      //    结尾 u=0 时 speed 恰好等于 cruise，与后续游动无缝衔接；起点速度是
      //    DASH_SPEED（约 5 倍巡游），冲得够快；中间是一条可见的滑行减速。
      if (f.dashT > 0) {
        const step = Math.min(dt, f.dashT)
        const r0 = clamp(f.dashT / DASH_TIME, 0, 1)
        const r1 = clamp((f.dashT - step) / DASH_TIME, 0, 1)
        const cruiseV = f.speed * f.boost
        // 峰值速度每帧按当前 cruise 反解（boost 会小幅回落，重新算就不会攒误差）
        const peak = dashPeak(cruiseV, f.dashLen)
        // 曲线分量：∫u² dt 从 r0 到 r1 的增量，再乘 (peak - cruise)·T
        const curve = (r0 * r0 * r0 - r1 * r1 * r1) / 3
        const extraDist = (peak - cruiseV) * DASH_TIME * curve
        const cos = Math.cos(f.angle)
        const sin = Math.sin(f.angle)
        f.x += cos * (cruiseV * step + extraDist)
        f.y += sin * (cruiseV * step + extraDist)
        f.dashT -= step
        // 摆尾频率同样随 u² 回落：结尾正好接回 FLAP_BASE，不会突变成抽搐
        f.flap = damp(f.flap, FLAP_BASE + 5 * r0 * r0, TURN_EASE * 2, dt)
        // 相位增量累加（见 Fish.wave 的说明），频率突变也不会让波形跳帧
        f.wave += f.flap * step
        f.boost = damp(f.boost, 1, 1.4, dt)
        continue
      }

      // 转向：先限幅再平滑。dt 越大越接近目标角，但绝不会一步转到头 ——
      // 这两步合起来才是「柔和」：限幅管住最快的角速度，平滑管住起步的突兀。
      const v = f.speed * f.boost
      // 角速度上限由游速与最小转弯半径共同决定（见 TURN_RADIUS 的说明）。
      // 这是「不要抽搐」的核心约束：慢速时不许快转。
      const turnCap = Math.min(MAX_TURN, v / Math.max(1, f.len * TURN_RADIUS))
      const turn = clamp(steer, -turnCap, turnCap)
      f.angle = wrapAngle(f.angle + turn * dt)

      // 摆尾频率也在平滑：进食时略快，但不会突然变成抽搐
      const wantFlap = FLAP_BASE + (f.boost - 1) * FLAP_BOOST
      f.flap = damp(f.flap, wantFlap, TURN_EASE, dt)
      f.wave += f.flap * dt

      f.boost = damp(f.boost, 1, 1.4, dt)
      // 速度恒定 = speed × boost，永远不打折。
      // 鱼的摆尾幅度是恒定的、只有频率随 boost 变，所以只要让速度接近 0，
      // 它就会在原地反复扭同一段身体 —— 那正是「停下抖动」的观感来源。
      f.x += Math.cos(f.angle) * v * dt
      f.y += Math.sin(f.angle) * v * dt
      this.keepInside(f, margin * 0.5)
    }

    // 爆掉的鱼在遍历结束后统一移除：在 for...of 里 splice 会跳过元素，
    // 而且 `pickFood`/`claimedBy` 在这一帧内还得能看到完整的成员表。
    if (this.bursts.length > 0) {
      const before = this.fishes.length
      this.fishes = this.fishes.filter((f) => !f.burst)
      // 炸掉几条就补几条小鱼，池子里的鱼数保持恒定（不会越炸越少、也不会炸空）。
      // 补的是**刚出生尺寸**的新鱼，所以「炸掉一条巨型鱼 → 换来一条小鱼」，
      // 长大的成就感有代价，池子也不会被大鱼占满。
      const lost = before - this.fishes.length
      for (let i = 0; i < lost; i++) {
        const fresh = this.makeFish(this.fishes.length)
        if (!fresh) break
        this.fishes.push(fresh)
        // 新鱼入水带一朵小水花（和出生时一致，由引擎消费）
        this.spawns.push({ x: fresh.x, y: fresh.y })
      }
    }
  }

  /**
   * 把鱼夹回池子里。
   *
   * 只靠「边界力往回顶」不够：转弯速率现在被 TURN_RADIUS 绑在游速上（拐得更慢，
   * 更像鱼），朝池壁直冲时会先冲出边界再被慢慢掰回来 —— 表现为鱼有一半身子
   * 漂在容器外。夹一下是最省事也最可靠的兜底。
   */
  private keepInside(f: Fish, margin: number): void {
    const minX = margin
    const maxX = Math.max(minX, this.width - margin)
    const minY = margin
    const maxY = Math.max(minY, this.height - margin)
    if (f.x < minX || f.x > maxX || f.y < minY || f.y > maxY) {
      f.x = clamp(f.x, minX, maxX)
      f.y = clamp(f.y, minY, maxY)
    }
  }

  /** 按 id 找饲料（id 是稳定身份，不是下标） */
  private findFood(id: number): FishFood | undefined {
    const foods = this.foods
    if (!foods) return undefined
    for (const food of foods) if (food.id === id) return food
    return undefined
  }

  /**
   * 给一条鱼挑目标饲料。
   *
   * 三条规则：
   * 1. 已经在追的那颗还在，就不换（避免两条鱼在同一颗上反复横跳）；
   * 2. 只考虑「闻得到」的饲料 —— 半径按容器尺寸缩放。远处的饲料不参与竞争，
   *    近处的鱼才有机会先吃到，这直接决定「投放后鱼是不是立刻有反应」；
   * 3. 一条鱼占一颗。饲料多于鱼时多出来的等下一批鱼来吃。
   */
  private pickFood(f: Fish): void {
    const foods = this.foods
    if (!foods || foods.length === 0) {
      f.target = -1
      return
    }
    if (f.target >= 0) {
      if (this.findFood(f.target)) return
      // 目标没了（被别人吃掉 / 化掉了），重新挑
      f.target = -1
    }

    // 闻到半径：短边的一半左右。太大等于全池可见（近处的鱼会被远处的抢走），
    // 太小则显得迟钝 —— 0.55 大约是容器短边的一半，实测投放后最先动的总是最近的几条。
    const smellRadius = clamp(Math.min(this.width, this.height) * SMELL, 150, 620)

    let best = -1
    let bestDist = smellRadius
    for (const food of foods) {
      if (this.claimedBy(food.id, f)) continue
      const d = Math.hypot(food.x - f.x, food.y - f.y)
      if (d <= bestDist) {
        bestDist = d
        best = food.id
      }
    }
    f.target = best
  }

  /**
   * 点一下鱼：它沿**当前朝向**窜出一个身位，速度从峰值平滑衰减到巡游速度
   * （不是掉头逃跑，也不是瞬间平移后硬停）。
   *
   * 返回是否命中，引擎据此决定水花大小（命中鱼时水花小一号，让两种反馈可区分）。
   */
  tap(x: number, y: number): boolean {
    let hit = false
    for (const f of this.fishes) {
      // 命中半径按体长缩放：鱼画得比较「胖」，用体长的一半多一点才点得准
      const reach = Math.max(18, f.len * HIT_REACH)
      if (Math.hypot(f.x - x, f.y - y) > reach) continue
      hit = true
      // 贴墙时缩短冲刺距离，别把鱼顶到池壁外面。方向不变，只是路程变短。
      const cos = Math.cos(f.angle)
      const sin = Math.sin(f.angle)
      const roomX = cos > 0 ? this.width - 8 - f.x : f.x - 8
      const roomY = sin > 0 ? this.height - 8 - f.y : f.y - 8
      const room = Math.min(
        Math.abs(cos) > 1e-3 ? roomX / Math.abs(cos) : Infinity,
        Math.abs(sin) > 1e-3 ? roomY / Math.abs(sin) : Infinity,
      )
      f.dashLen = Math.max(0, Math.min(f.len, room))
      f.dashT = DASH_TIME
      // 冲刺期间不追饲料（否则一个 `pickFood` 就会把朝向扭掉，轨迹就弯了）
      f.target = -1
    }
    return hit
  }

  /** 这颗饲料是否已经被别的鱼占住，或本帧已被判定吃掉 */
  private claimedBy(id: number, self: Fish): boolean {
    if (this.eaten.includes(id)) return true
    for (const other of this.fishes) {
      if (other !== self && other.target === id) return true
    }
    return false
  }

  /**
   * 把鱼画进 2D canvas（尺寸 = 容器 CSS px × dpr 的变换由调用方 apply）。
   * 每帧整层清空重画：鱼的数量个位数，2D canvas 这点工作量远低于一次 WebGL blit。
   */
  draw(ctx: CanvasRenderingContext2D, _time: number): void {
    for (const f of this.fishes) this.drawOne(ctx, f)
  }

  /**
   * 把饲料也画进同一张鱼层。
   *
   * 刻意和鱼共用一层：这样饲料自动获得水面 shader 给鱼的那套折射/暗影，
   * 看起来和鱼处在同一层水里，而不是贴在屏幕上的一堆小点。
   */
  drawFood(ctx: CanvasRenderingContext2D, foods: readonly FishFood[], time: number): void {
    for (const food of foods) {
      // 化开的过程：最后 2 秒缩小、变淡，别让它们凭空消失
      const fade = food.life > 2 ? 1 : Math.max(0, food.life / 2)
      const bob = Math.sin(time * 1.6 + food.seed) * 1.2
      const r = 2.6 * (0.6 + 0.4 * fade)
      ctx.beginPath()
      ctx.arc(food.x, food.y + bob, r * 1.9, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(214,178,110,${0.18 * fade})`
      ctx.fill()
      ctx.beginPath()
      ctx.arc(food.x, food.y + bob, r, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(236,203,140,${0.92 * fade})`
      ctx.fill()
    }
  }

  private drawOne(ctx: CanvasRenderingContext2D, f: Fish): void {
    const n = BODY_SEGMENTS
    const body = f.white ? WHITE : ORANGE
    const patch = f.white ? RED : WHITE
    // 摆尾相位用累积量 f.wave（见 Fish.wave），**不要**写成 time * f.flap：
    // 频率一变，`time * flap` 会让相位整体跳一大截，鱼身瞬间被甩到另一个波形位置。
    const phase = f.wave + f.seed * 0.7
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
    // 用平滑后的摆尾频率而不是写死的 6 rad/s：硬编码的频率与游速无关，
    // 在水里看起来像一直在「扇翅膀」
    const finWag = Math.sin(phase * 0.6 + f.seed * 2) * 0.26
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
