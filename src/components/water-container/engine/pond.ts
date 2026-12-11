/**
 * 水面引擎：把「内容 / 鱼 / 涟漪 / 水」这四件事串成一帧。
 *
 * 两种模式的差别只在最后一步合成（见 water-shader.ts 的 uUseScene 分支）：
 *
 * - live（HTML-in-Canvas）：容器的真实 DOM 被画进一张 canvas 当水底，shader 做
 *   折射 + 色散 + 鱼影，整块画面由 WebGL 输出；点击/输入仍然落在真实 DOM 上。
 * - fallback：没有 HTML-in-Canvas 的浏览器。内容照常渲染，WebGL 画布用 screen
 *   混合叠在上面只「加光」（水面亮丝 + 涟漪 + 鱼的亮色块），不碰内容像素 ——
 *   和 src/fx 那套覆盖层同一条约定，可读性由它保证。
 *
 * 引擎不认识 React：输入是 DOM 元素，输出在自己创建的 canvas 上，卸载只要
 * dispose() 一次。这样组件层可以随时重建它（比如探测失败时降级）。
 */

import { clamp } from '../../../lib/math'
import {
  patchWaterConfig,
  resolveWaterConfig,
  type PondMode,
  type WaterConfig,
  type WaterConfigInput,
} from './config'

// 引擎层对外也 re-export 一份：组件只 import pond 就够，不用同时记住 config 模块
export type { PondMode, WaterConfig, WaterConfigInput }
import { FishFlock, type FishFood } from './fish'
import { createDrawablePainter } from './html-in-canvas'
import {
  FULLSCREEN_VERTEX,
  collectUniforms,
  createFullscreenQuad,
  createProgram,
  createTexture,
  uploadTexture,
} from './gl'
import { RippleField, rippleGridSize } from './ripples'
import { PondScenery } from './scenery'
import { WATER_FRAGMENT } from './water-shader'

/** 画布类纹理的单元分配：改这里也要改下面四行 uniform1i */
const UNIT_SCENE = 0
const UNIT_KOI = 1
const UNIT_HEIGHT = 2
const UNIT_DECOR = 3

const UNIFORM_NAMES = [
  'uScene',
  'uKoi',
  'uHeight',
  'uDecor',
  'uTexel',
  'uTime',
  'uAspect',
  'uUseScene',
  'uRefract',
  'uCaustic',
  'uSpecular',
  'uCrest',
  'uTint',
  'uWaterTint',
  'uHover',
] as const

type UniformName = (typeof UNIFORM_NAMES)[number]

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

/** drawElementImage 连续失败到这个次数，就认定这台浏览器其实不干活，降级 */
const MAX_PAINT_FAILURES = 3

/** 饲料在水里下沉的速度（CSS px/s）与寿命（秒） */
const FOOD_SINK = 5
const FOOD_LIFE = 14
/** 一次最多同时存在的饲料数：太多鱼就吃不过来了，画面也会变成一锅粥 */
const FOOD_MAX = 24

export interface PondParams {
  /** 容器根元素：量尺寸、挂指针监听 */
  root: HTMLElement
  /** WebGL 画布（组件渲染，引擎负责上下文和尺寸） */
  waterCanvas: HTMLCanvasElement
  /** 容器内容元素 */
  content: HTMLElement
  mode: PondMode
  /** live 模式必传：承载内容像素的那张 2D canvas */
  sceneCanvas?: HTMLCanvasElement | null
  /** 无操作时也偶尔丢一颗水滴，让水面一直在动 */
  ambient?: boolean
  /** 参数配置（只写想改的项，其余走默认值） */
  config?: WaterConfigInput
  /** live 模式下 drawElementImage 实际不工作时通知组件降级 */
  onDegrade?: (reason: string) => void
}

export interface PondHandle {
  /** 在容器坐标系（CSS px）里激起一圈涟漪 */
  splash(x: number, y: number, strength?: number): void
  /**
   * 投放饲料。不传坐标就在水面随机撒一把；返回实际投放的颗数。
   * 鱼会自己挑最近的游过去吃。
   */
  feed(count?: number): number
  /** 把鱼全部换到随机位置（位置固定的调试场景用得上） */
  respawnFish(): void
  /**
   * 运行期热更新参数：只传要改的项，其余沿用当前值。
   * 改分辨率/涟漪相关项会重建高度场（会清掉正在扩散的波纹）。
   */
  setConfig(patch: WaterConfigInput): void
  /** 当前生效的完整配置（调试/调参面板用） */
  readonly config: WaterConfig
  dispose(): void
  /** 仅 dev 构建下存在：调参页用它读内部状态（鱼的位置、涟漪场尺寸等） */
  readonly debug?: {
    field: () => RippleField
    fishes: () => readonly { x: number; y: number }[]
    foods: () => readonly FishFood[]
    koiCanvas: HTMLCanvasElement
    decorCanvas: HTMLCanvasElement
    /** 荷叶快照：位置/半径/当前速度（调参页用它验证「点了会滑」） */
    lilies: () => readonly { x: number; y: number; r: number; vx: number; vy: number }[]
  }
}

interface Theme {
  floor: string
  floorEdge: string
  tint: [number, number, number]
}

interface GlResources {
  program: WebGLProgram
  uniforms: Record<UniformName, WebGLUniformLocation | null>
  bindQuad: (program: WebGLProgram) => void
  texScene: WebGLTexture
  texKoi: WebGLTexture
  texHeight: WebGLTexture
  texDecor: WebGLTexture
}

export function createPond(params: PondParams): PondHandle | null {
  const {
    root,
    waterCanvas,
    content,
    mode,
    sceneCanvas,
    ambient = true,
    onDegrade,
  } = params

  /**
   * 生效中的完整配置。用 let 而不是 const：setConfig 要原地替换，
   * 但读它的地方（applySize / render / updateRipples）都闭包捕获这个变量，
   * 所以替换后下一个 tick 就生效，无需重建引擎。
   */
  let config = resolveWaterConfig(mode, params.config)

  const context = waterCanvas.getContext('webgl', {
    // 两种模式都写 alpha=1（见 shader 的 gl_FragColor）。alpha:true 是为了 fallback
    // 模式下画布能透出下面的正文 —— 那样 screen 混合才有东西可叠。
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    powerPreference: 'high-performance',
    // dev 下保留缓冲：调试页/控制台才能 readPixels、toDataURL 取到当前帧（和 fx stage
    // 的做法一致）。生产关掉，否则每帧都要多一次拷贝。
    preserveDrawingBuffer: import.meta.env.DEV,
  })
  // 拿不到 WebGL（老设备/显卡黑名单）时组件会降级成纯内容
  if (!context) return null
  const gl: WebGLRenderingContext = context

  const reducedMotion = matchMedia(REDUCED_MOTION).matches
  const size = { width: 1, height: 1, dpr: 1 }

  // ---------- GL 资源 ----------
  let res: GlResources
  try {
    const program = createProgram(gl, FULLSCREEN_VERTEX, WATER_FRAGMENT)
    const uniforms = collectUniforms(gl, program, UNIFORM_NAMES)
    const bindQuad = createFullscreenQuad(gl)
    res = {
      program,
      uniforms,
      bindQuad,
      texScene: createTexture(gl, UNIT_SCENE),
      texKoi: createTexture(gl, UNIT_KOI),
      texHeight: createTexture(gl, UNIT_HEIGHT),
      texDecor: createTexture(gl, UNIT_DECOR),
    }
    gl.useProgram(program)
    gl.uniform1i(uniforms.uScene, UNIT_SCENE)
    gl.uniform1i(uniforms.uKoi, UNIT_KOI)
    gl.uniform1i(uniforms.uHeight, UNIT_HEIGHT)
    gl.uniform1i(uniforms.uDecor, UNIT_DECOR)
    // 三张「画布类」纹理都要翻 Y：WebGL 贴图的 (0,0) 在左下角，而 canvas 的第 0 行
    // 在顶部。高度场的第 0 行同样是容器顶部，一起翻过来，采样代码就能统一写 vUv。
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    // 高度场宽度不保证是 4 的倍数，默认的 4 字节对齐会把每一行错开
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.clearColor(0, 0, 0, 0)
  } catch (error) {
    console.warn('[water-container] 水面着色器初始化失败，已降级', error)
    return null
  }
  const { program, uniforms, bindQuad, texScene, texKoi, texHeight, texDecor } = res

  let disposed = false
  let raf = 0
  let lastAt = 0
  let elapsed = 0

  // ---------- 主题：从 CSS 变量读，调色不用改代码 ----------
  let theme: Theme = {
    floor: '#123a34',
    floorEdge: '#06110f',
    tint: [0.16, 0.42, 0.4],
  }

  function readTheme(): void {
    const style = getComputedStyle(root)
    const pick = (name: string, fallback: string): string =>
      style.getPropertyValue(name).trim() || fallback
    // 优先级：config.look.tintColor（props/运行期配置）> CSS 变量 --wc-tint > 默认值。
    // 这样两种调节方式都能用：想「跟着主题走」就用 CSS 变量，想「这个实例单独定色」
    // 就传 tintColor。
    const tintSource = config.look.tintColor ?? pick('--wc-tint', 'rgb(40 107 102)')
    theme = {
      floor: pick('--wc-floor', '#123a34'),
      floorEdge: pick('--wc-floor-edge', '#06110f'),
      tint: parseRgb(tintSource, [0.16, 0.42, 0.4]),
    }
  }

  // ---------- 水底缓存（live 模式：池底 + 石子，画一次复用）----------
  const floorCache = document.createElement('canvas')
  let floorDirty = true

  function paintFloor(): void {
    const w = Math.max(1, Math.round(size.width * size.dpr))
    const h = Math.max(1, Math.round(size.height * size.dpr))
    if (floorCache.width !== w) floorCache.width = w
    if (floorCache.height !== h) floorCache.height = h
    const ctx = floorCache.getContext('2d')
    if (!ctx) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, w, h)

    const cx = w / 2
    const cy = h * 0.45
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(w, h) * 0.72)
    grad.addColorStop(0, theme.floor)
    grad.addColorStop(1, theme.floorEdge)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)

    // 石子：固定种子的伪随机，每次刷新的位置都一样，调视觉时不会「换一张图」
    let seed = 7
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647
      return (seed - 1) / 2147483646
    }
    const count = Math.min(900, Math.round((w * h) / (9000 * size.dpr * size.dpr)))
    for (let i = 0; i < count; i++) {
      const x = rand() * w
      const y = rand() * h
      const r = (4 + rand() * 16) * size.dpr
      ctx.fillStyle = rand() < 0.5 ? 'rgba(2,14,12,0.34)' : 'rgba(74,116,104,0.16)'
      ctx.beginPath()
      ctx.ellipse(x, y, r, r * (0.6 + rand() * 0.4), rand() * 3, 0, Math.PI * 2)
      ctx.fill()
    }
    floorDirty = false
  }

  // ---------- 鱼 ----------
  const koiCanvas = document.createElement('canvas')
  const koiCtx = koiCanvas.getContext('2d')
  const flock = new FishFlock({ width: 1, height: 1 })
  /** 每条鱼下一次扰动水面的倒计时，和 flock 的成员一一对应 */
  let fishTimers: number[] = []

  // ---------- 景物（月亮 / 萤火虫 / 荷叶）----------
  /**
   * 单独一张 canvas，最后合成时压在鱼之上。
   *
   * 为什么不并进 koiCanvas：画在鱼之后会让荷叶盖住鱼，而鱼应该在水里游、
   * 荷叶浮在水面（在上）。分层后顺序就由 shader 里的合成顺序决定，能精确控制。
   */
  const decorCanvas = document.createElement('canvas')
  const decorCtx = decorCanvas.getContext('2d')
  const scenery = new PondScenery()

  // ---------- 饲料 ----------
  /**
   * 池子里的饲料。鱼群通过 setFoods 拿到的就是这个数组的引用，
   * 所以**只能原地增删**（push / splice），不能整体重新赋值 ——
   * 换了新数组鱼群手里还是旧的那个。
   */
  const foods: FishFood[] = []
  let nextFoodId = 1
  // 只在建引擎时接一次：foods 是原地增删的，引用不会变
  flock.setFoods(foods)

  // ---------- 涟漪 ----------
  let field = new RippleField(64, 64)

  // ---------- live：把内容画进 scene canvas ----------
  const sceneCtx = mode === 'live' && sceneCanvas ? sceneCanvas.getContext('2d') : null
  const painter =
    mode === 'live' && sceneCanvas && sceneCtx
      ? createDrawablePainter(sceneCanvas, content)
      : null
  let sceneDirty = true
  let paintFailures = 0

  function onPaint(): void {
    if (disposed || !sceneCtx || !sceneCanvas) return
    sceneDirty = true
    sceneCtx.setTransform(1, 0, 0, 1, 0, 0)
    sceneCtx.clearRect(0, 0, sceneCanvas.width, sceneCanvas.height)
    if (floorDirty) paintFloor()
    sceneCtx.drawImage(floorCache, 0, 0)

    // 内容铺满容器：偏移恒为 0，DOM 位置和绘制位置天然重合（命中测试不用额外修正）。
    // dpr 由 drawElementImage 内部乘（见 html-in-canvas.ts）。
    const transform = painter?.paint(sceneCtx) ?? null
    if (!transform) {
      paintFailures++
      if (paintFailures === MAX_PAINT_FAILURES) {
        console.warn('[water-container] drawElementImage 无法工作，改为叠加模式')
        onDegrade?.('drawElementImage failed')
      }
      return
    }
    paintFailures = 0
    content.style.transform = transform
  }

  if (mode === 'live' && sceneCanvas) {
    sceneCanvas.addEventListener('paint', onPaint)
  }

  function requestScenePaint(): void {
    if (!painter) return
    if (floorDirty) paintFloor()
    // 没有变化时浏览器不会主动派发 paint 事件，首帧必须手动要一次
    ;(sceneCanvas as { requestPaint?: () => void } | null)?.requestPaint?.()
  }

  // ---------- 尺寸 ----------
  function applySize(): void {
    const rect = root.getBoundingClientRect()
    const width = Math.round(rect.width)
    const height = Math.round(rect.height)
    if (width < 4 || height < 4) return

    size.width = width
    size.height = height
    size.dpr = Math.min(window.devicePixelRatio || 1, config.look.dpr)

    waterCanvas.width = Math.round(width * size.dpr)
    waterCanvas.height = Math.round(height * size.dpr)

    // 鱼层按 CSS px 渲染（不乘 dpr）：鱼是糊一点更好看的软形状，而且每帧都要整张
    // 上传成纹理，乘 dpr 等于每帧多传 4 倍数据。
    koiCanvas.width = width
    koiCanvas.height = height

    // 景物层同样按 CSS px：月亮/荷叶是大块柔和的形状，dpr 提升看不出来
    decorCanvas.width = width
    decorCanvas.height = height
    scenery.resize(width, height)

    const grid = rippleGridSize(width, height, config.ripple.resolution)
    if (grid.w !== field.width || grid.h !== field.height) {
      field = new RippleField(grid.w, grid.h)
    } else {
      field.reset()
    }

    flock.resize(width, height)
    fishTimers = flock.heads.map(() => Math.random() * 2)
    // 新入水的鱼带一朵小水花：位置随机之后，这一下也让「鱼是从哪来的」有个交代。
    // 同时也把 takeSpawns 清空，避免它在 resize 之间一直堆着。
    for (const spot of flock.takeSpawns()) {
      field.drop(
        spot.x / Math.max(1, width),
        spot.y / Math.max(1, height),
        clamp(field.width / 140, 1.4, 3),
        8,
      )
    }

    if (sceneCanvas) {
      sceneCanvas.width = Math.round(width * size.dpr)
      sceneCanvas.height = Math.round(height * size.dpr)
    }

    readTheme()
    floorDirty = true
    // 改 canvas.width 会清空内容，必须重新要一次 paint（这也是首帧的来源）
    requestScenePaint()
  }

  // ---------- 指针 ----------
  let pointerInside = false
  let hoverX = 0
  let hoverY = 0
  /** 指针最近移动的强度 0..1，用来淡出光斑（停下后不会留一个死点） */
  let hoverGlow = 0
  let lastDropX = Number.NaN
  let lastDropY = Number.NaN
  /**
   * 最近一次 touch 事件的时间戳，用于和兼容 pointer 事件去重。
   *
   * 定义在指针状态区而不是触摸 handler 旁边：`onPointerMove` 会读它，
   * 放在后面会触发 const/let 的 TDZ 错误。
   */
  let lastTouchAt = 0
  const TOUCH_DEDUPE_MS = 24

  /**
   * 容器坐标（CSS px）→ 归一化 → 高度场丢一颗水滴。
   * 高度场的半径单位是「格」，所以必须跟着网格尺寸走，不能写死像素。
   */
  function splash(x: number, y: number, amplitude: number, radiusScale = 1): void {
    field.drop(
      x / Math.max(1, size.width),
      y / Math.max(1, size.height),
      clamp(field.width / 90, 2.5, 7) * radiusScale * config.ripple.radius,
      amplitude,
    )
  }

  function localPoint(event: PointerEvent): { x: number; y: number } {
    const rect = root.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  /** 触摸点 → 容器坐标。触摸事件没有 clientX，坐标在 touches/changedTouches 里 */
  function touchPoint(touch: Touch): { x: number; y: number } {
    const rect = root.getBoundingClientRect()
    return { x: touch.clientX - rect.left, y: touch.clientY - rect.top }
  }

  /**
   * 把「指针拖过一段路径」这件事实现在一处，pointer 与 touch 两条入口都调它。
   *
   * 分开写会导致两条通路的丢水花密度/强度不一致（这也是移动端看起来「没反应」
   * 之外常见的第二个坑）。
   */
  function dragTo(x: number, y: number): void {
    pointerInside = x >= 0 && y >= 0 && x <= size.width && y <= size.height
    hoverX = x
    hoverY = y
    if (!pointerInside) {
      flock.setPointer(-1e4, -1e4, false)
      return
    }
    hoverGlow = 1
    flock.setPointer(x, y, true)

    // 按位移增量丢水滴：手划得快时两个事件隔得很远，只在事件点上丢会断成一串点
    if (Number.isNaN(lastDropX)) {
      lastDropX = x
      lastDropY = y
      return
    }
    const dx = x - lastDropX
    const dy = y - lastDropY
    const dist = Math.hypot(dx, dy)
    if (dist < 3) return
    // 沿路径插值，最多补 6 个点（再快就牺牲精度，看起来仍是一整条拖痕）
    const steps = Math.min(6, Math.max(1, Math.round(dist / 7)))
    const strength = clamp(Math.min(dist, 42) / 42, 0.15, 0.8) * config.ripple.dragStrength
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      splash(lastDropX + dx * t, lastDropY + dy * t, strength)
    }
    lastDropX = x
    lastDropY = y
  }

  /** 落点：点中鱼 / 荷叶就让它动起来，否则丢一颗明显的水滴 */
  function pressAt(x: number, y: number): void {
    if (x < 0 || y < 0 || x > size.width || y > size.height) return
    // 点鱼儿：它会沿当前朝向窜出一个身位。这一步要**在**丢水花之前做，
    // 因为命中鱼时水花要小一号，不然「点了鱼」和「点了水面」的反馈完全一样，
    // 用户不知道点中了没有。
    const hitFish = flock.tap(x, y)
    // 点荷叶：让它顺着力方向滑开。荷叶浮在水面上，点在它身上就先别穿越去点水。
    // 顺序放在鱼之后：鱼在水里游，视觉上更「前面」，同时压住时的优先级也一致。
    const hitLily = !hitFish && scenery.poke(x, y) >= 0
    const tapped = hitFish || hitLily
    splash(x, y, tapped ? config.ripple.tapStrength * 0.5 : config.ripple.tapStrength, tapped ? 1.1 : 1.7)
  }

  function onPointerMove(event: PointerEvent): void {
    // 触摸设备会同时派发 touch 与兼容 pointer 事件；touch 那一路已处理过就别重复丢水花
    if (event.pointerType === 'touch' && performance.now() - lastTouchAt < TOUCH_DEDUPE_MS) return
    const { x, y } = localPoint(event)
    dragTo(x, y)
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.pointerType === 'touch' && performance.now() - lastTouchAt < TOUCH_DEDUPE_MS) return
    const { x, y } = localPoint(event)
    pressAt(x, y)
  }

  /**
   * 触摸输入。
   *
   * 为什么必须单独一套：引擎原本只听 pointer 事件，而**合成 touch 事件并不会
   * 派发 pointer 事件**（实测 Chrome 里 `touchstart/touchmove` 只触发 touch 系列）。
   * 于是移动端上划水面完全没反应。
   *
   * 去重：真实触摸设备上，浏览器通常**两者都派发**（touch + 兼容 pointer），
   * 两条通路都处理会让一次划动丢双倍水花。用时间戳去重 —— 同一帧内先到的那条赢。
   * （`lastTouchAt` / `TOUCH_DEDUPE_MS` 声明在指针状态区，见上面。）
   */

  function onTouchStart(event: TouchEvent): void {
    const touch = event.changedTouches[0]
    if (!touch) return
    lastTouchAt = performance.now()
    const { x, y } = touchPoint(touch)
    // 触摸是从「接触」开始的一次全新手势：先清掉上一段的轨迹锚点，
    // 否则首帧会从上次抬手的旧位置拉一条线过来
    lastDropX = Number.NaN
    lastDropY = Number.NaN
    pressAt(x, y)
    dragTo(x, y)
  }

  function onTouchMove(event: TouchEvent): void {
    const touch = event.changedTouches[0]
    if (!touch) return
    lastTouchAt = performance.now()
    const { x, y } = touchPoint(touch)
    dragTo(x, y)
    // live 模式下水面既是内容又是交互区：不阻止默认行为，手指一划就变成滚页面，
    // 水波还没画出来就被滚走了。fallback 要留竖向滚动（见 CSS 的 touch-action）。
    if (mode === 'live' && event.cancelable) event.preventDefault()
  }

  function onTouchEnd(): void {
    // 抬手不是「离开容器」：只是这一次划动结束。
    // 光斑要留着（桌面端 pointerleave 才代表真的移出去了），所以这里只清轨迹锚点。
    lastDropX = Number.NaN
    lastDropY = Number.NaN
    lastTouchAt = performance.now()
  }

  function onPointerLeave(): void {
    pointerInside = false
    hoverGlow = 0
    lastDropX = Number.NaN
    lastDropY = Number.NaN
    flock.setPointer(-1e4, -1e4, false)
  }

  /**
   * 投放饲料：在水面靠上的部分随机撒一把。
   *
   * 撒在上半区是刻意的 —— 饲料会慢慢下沉，鱼从下面迎上去吃，比让饲料
   * 出现在水底（鱼得往下钻）更符合「喂食」的直觉。
   */
  function feed(count = 5): number {
    if (size.width < 20 || size.height < 20) return 0
    const room = FOOD_MAX - foods.length
    if (room <= 0) return 0
    const n = clamp(Math.round(count), 1, room)
    const padX = Math.min(60, size.width * 0.12)
    const padTop = Math.min(70, size.height * 0.16)
    for (let i = 0; i < n; i++) {
      const x = padX + Math.random() * Math.max(1, size.width - padX * 2)
      const y = padTop + Math.random() * Math.max(1, size.height * 0.42)
      foods.push({ id: nextFoodId++, x, y, life: FOOD_LIFE, seed: Math.random() * 100 })
      // 入水那一下要有动静：一颗小水滴，比凭空出现可信
      field.drop(
        x / Math.max(1, size.width),
        y / Math.max(1, size.height),
        clamp(field.width / 110, 1.8, 4),
        14,
      )
    }
    return n
  }

  // 监听挂在容器根元素上：live 模式下内容在 canvas 内部，事件照样冒泡到这里
  root.addEventListener('pointermove', onPointerMove, { passive: true })
  root.addEventListener('pointerdown', onPointerDown, { passive: true })
  root.addEventListener('pointerleave', onPointerLeave)
  root.addEventListener('pointercancel', onPointerLeave)
  // 触摸必须单独挂：合成 touch 事件不会派发 pointer（见 onTouchStart 的说明）。
  // touchmove **不能** passive —— 它在 live 模式下要 preventDefault 阻止滚页。
  root.addEventListener('touchstart', onTouchStart, { passive: true })
  root.addEventListener('touchmove', onTouchMove, { passive: false })
  root.addEventListener('touchend', onTouchEnd, { passive: true })
  root.addEventListener('touchcancel', onTouchEnd, { passive: true })

  // ---------- 可见性：离屏 / 切后台就停 rAF ----------
  let visible = document.visibilityState !== 'hidden'
  let intersecting = true

  function syncRunning(): void {
    const shouldRun = visible && intersecting && !disposed
    if (shouldRun && !raf) {
      lastAt = 0
      raf = requestAnimationFrame(tick)
    } else if (!shouldRun && raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
  }

  const onVisibility = (): void => {
    visible = document.visibilityState !== 'hidden'
    syncRunning()
  }
  document.addEventListener('visibilitychange', onVisibility)

  const io =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          intersecting = entries.some((entry) => entry.isIntersecting)
          syncRunning()
        })
      : null
  io?.observe(root)

  const ro = new ResizeObserver(() => applySize())
  ro.observe(root)

  // ---------- 主循环 ----------
  let ambientTimer = config.ambient.interval[0]

  function updateFish(dt: number, time: number): void {
    // 减少动效时鱼几乎不动，也就不躲指针（「不动」和「躲」会互相打架）
    if (!reducedMotion) {
      updateFoods(dt)
      flock.update(dt, time)
      // 爆掉的鱼会散成饲料，必须在 update 之后、draw 之前处理：
      // 鱼群那边已经把爆掉的成员移除了，这里的 heads 是本帧剩下的鱼。
      collectBursts()
    }
    flock.setPointer(hoverX, hoverY, pointerInside && hoverGlow > 0.05)

    if (!koiCtx) return
    koiCtx.setTransform(1, 0, 0, 1, 0, 0)
    koiCtx.clearRect(0, 0, koiCanvas.width, koiCanvas.height)
    flock.draw(koiCtx, time)
    if (foods.length > 0) flock.drawFood(koiCtx, foods, time)

    // 景物层每帧整张重画：萤火虫在漂、月亮在呼吸、荷叶在起伏。
    // 荷叶被点过之后还要滑行 —— 先推进速度再画，画的才是这一帧的位置。
    // 这一步不受 reducedMotion 影响：它是「用户主动触发」的反馈，
    // 和自动播放的装饰动画不是一回事（后者才该被减弱动效关掉）。
    scenery.update(dt)
    if (decorCtx) {
      decorCtx.setTransform(1, 0, 0, 1, 0, 0)
      decorCtx.clearRect(0, 0, decorCanvas.width, decorCanvas.height)
      scenery.draw(decorCtx, time)
    }

    if (reducedMotion) return
    // 鱼自己也会推开一点水：一个合格的池子不该只在人碰它时才动
    const heads = flock.heads
    // fishTimers 与 heads 一一对应。爆掉补鱼后成员会移位，长度也可能临时对不上；
    // 这里只管截短 + 用 `?? 0` 兜底新元素（倒计时只是环境水滴的随机节拍，错位无影响）。
    if (fishTimers.length > heads.length) fishTimers.length = heads.length
    for (let i = 0; i < heads.length; i++) {
      fishTimers[i] = (fishTimers[i] ?? 0) - dt
      if (fishTimers[i] > 0) continue
      fishTimers[i] = 1.4 + Math.random() * 1.8
      // 振幅只有一点点：够看出"鱼在动水"，不至于翻起浪
      field.drop(
        heads[i].x / Math.max(1, size.width),
        heads[i].y / Math.max(1, size.height),
        2.2,
        3,
      )
    }
  }

  /**
   * 处理本帧爆掉的鱼：在原地撒一把饲料 + 一朵明显的水花。
   *
   * 鱼爆掉不是凭空消失：它变回饲料，于是池子里的食物变多、其他鱼会过来吃 ——
   * 形成「长大 → 爆掉 → 喂饱别的鱼」的循环，而不是单向前进的死路。
   * 同时鱼群那边会补上同等数量的小鱼（见 FishFlock.update 末尾）。
   */
  function collectBursts(): void {
    const bursts = flock.takeBursts()
    if (bursts.length === 0) return
    for (const burst of bursts) {
      // 大水花：体长越大炸得越开，这是爆掉时唯一能看见的物理反馈
      field.drop(
        burst.x / Math.max(1, size.width),
        burst.y / Math.max(1, size.height),
        clamp(burst.len / 12, 4, 14),
        clamp(burst.len * 0.5, 30, 90),
      )
      // 散成饲料。池子有上限，满了就少散几颗（不能因为爆掉把 FOOD_MAX 冲破）
      const room = FOOD_MAX - foods.length
      const n = Math.min(burst.foods, Math.max(0, room))
      for (let i = 0; i < n; i++) {
        // 撒在鱼身范围里，看起来是「从鱼身上炸出来的」而不是从一点冒出来
        const spread = Math.max(14, burst.len * 0.35)
        const a = Math.random() * Math.PI * 2
        const r = Math.sqrt(Math.random()) * spread
        foods.push({
          id: nextFoodId++,
          x: clamp(burst.x + Math.cos(a) * r, 0, size.width),
          y: clamp(burst.y + Math.sin(a) * r, 0, size.height),
          life: FOOD_LIFE,
          seed: Math.random() * 100,
        })
      }
    }
    // 补齐的小鱼要立刻有一朵入水水花。`takeSpawns` 平时由 applySize 消费，
    // 但补鱼不经过 resize，不在这里读一次就会一直堆到下次改尺寸才一起冒出来。
    for (const spot of flock.takeSpawns()) {
      field.drop(
        spot.x / Math.max(1, size.width),
        spot.y / Math.max(1, size.height),
        clamp(field.width / 140, 1.4, 3),
        8,
      )
    }
  }

  /**
   * 饲料自己的生命周期：被吃掉 → 删；慢慢下沉 → 到底就停；寿命到 → 化掉。
   *
   * 顺序有讲究：先处理「被吃掉」再清理过期的。反过来的话，一帧内过期的饲料
   * 被删掉后下标整体前移，会让还在追它的鱼指向另一颗 —— 所以鱼群那边改用
   * 稳定 id 认目标（见 FishFood.id），这里删谁都安全。
   */
  function updateFoods(dt: number): void {
    if (foods.length === 0) return

    const eaten = flock.takeEaten()
    if (eaten.length > 0) {
      for (const id of eaten) {
        const index = foods.findIndex((food) => food.id === id)
        if (index < 0) continue
        const food = foods[index]
        // 吃掉的瞬间在嘴边留一朵小涟漪：这是「吃到了」唯一能看见的反馈
        field.drop(
          food.x / Math.max(1, size.width),
          food.y / Math.max(1, size.height),
          clamp(field.width / 130, 1.4, 3),
          9,
        )
        foods.splice(index, 1)
      }
    }

    // 倒着遍历：splice 不会打乱还没访问到的下标
    for (let i = foods.length - 1; i >= 0; i--) {
      const food = foods[i]
      food.life -= dt
      // 沉到池底就躺在那里等鱼来吃，不再往下走（否则会穿过池壁）
      const floor = size.height - Math.max(18, size.height * 0.08)
      if (food.y < floor) food.y = Math.min(floor, food.y + FOOD_SINK * dt)
      if (food.life <= 0) foods.splice(i, 1)
    }
  }

  function updateRipples(dt: number): void {
    const { interval, strength } = config.ambient
    if (!reducedMotion && ambient && strength > 0) {
      ambientTimer -= dt
      if (ambientTimer <= 0) {
        ambientTimer = interval[0] + Math.random() * (interval[1] - interval[0])
        // 强度换算成振幅：strength 是 0~120 的「主观强度」，振幅取它的 70%~100%
        field.drop(Math.random(), Math.random(), 2.4, strength * (0.7 + Math.random() * 0.3))
      }
    }
    // 子步数与阻尼都可配：1 步波速明显偏慢，2 步是默认手感（见 RippleField.step）
    field.step(config.ripple.damping, config.ripple.steps)
  }

  function uploadHeight(): void {
    gl.activeTexture(gl.TEXTURE0 + UNIT_HEIGHT)
    gl.bindTexture(gl.TEXTURE_2D, texHeight)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.LUMINANCE,
      field.width,
      field.height,
      0,
      gl.LUMINANCE,
      gl.UNSIGNED_BYTE,
      field.bytes,
    )
  }

  function render(time: number): void {
    if (sceneCtx && sceneCanvas && sceneDirty) {
      uploadTexture(gl, UNIT_SCENE, texScene, sceneCanvas)
      sceneDirty = false
    }
    uploadTexture(gl, UNIT_KOI, texKoi, koiCanvas)
    uploadTexture(gl, UNIT_DECOR, texDecor, decorCanvas)
    uploadHeight()

    gl.viewport(0, 0, waterCanvas.width, waterCanvas.height)
    gl.useProgram(program)
    bindQuad(program)

    const live = mode === 'live'
    const look = config.look
    gl.uniform2f(uniforms.uTexel, 1 / field.width, 1 / field.height)
    // motion 只是把时钟放慢/冻结；涟漪的扩散仍按真实 dt 走，
    // 否则 motion=0 会让水波停在半路（那不是「静止的水面」，是坏掉的水面）
    gl.uniform1f(uniforms.uTime, time * look.motion)
    gl.uniform1f(uniforms.uAspect, size.width / Math.max(1, size.height))
    gl.uniform1f(uniforms.uUseScene, live ? 1 : 0)
    // 折射用 uv 单位：容器越大、同样的梯度在屏幕上位移越多，视觉上才是「一样的水」
    gl.uniform1f(uniforms.uRefract, look.refract)
    gl.uniform1f(uniforms.uCaustic, look.caustic)
    gl.uniform1f(uniforms.uSpecular, look.specular)
    gl.uniform1f(uniforms.uCrest, look.crest)
    gl.uniform1f(uniforms.uTint, look.tint)
    gl.uniform3f(uniforms.uWaterTint, theme.tint[0], theme.tint[1], theme.tint[2])

    hoverGlow = Math.max(0, hoverGlow - 0.02)
    gl.uniform4f(
      uniforms.uHover,
      hoverX / Math.max(1, size.width),
      // 贴图 v 从容器底部算起（UNPACK_FLIP_Y），容器坐标是 y 向下，这里换过来
      1 - hoverY / Math.max(1, size.height),
      pointerInside ? 1 : 0,
      hoverGlow,
    )

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  function tick(now: number): void {
    if (disposed) return
    raf = requestAnimationFrame(tick)
    if (!lastAt) lastAt = now
    // clamp：切回前台时 dt 可能是几十秒，不夹住会让整片水一次性抽干
    const dt = Math.min(Math.max((now - lastAt) / 1000, 0), 0.05)
    lastAt = now
    elapsed += dt * (reducedMotion ? 0.35 : 1)

    updateFish(dt, elapsed)
    updateRipples(dt)
    render(now / 1000)
  }

  applySize()
  raf = requestAnimationFrame(tick)

  /**
   * 运行期热更新。
   *
   * 为什么要分「轻/重」两类处理：
   * - 大部分参数（观感强度、强度、阻尼、子步数）每帧都会被读到，替换 config 即可；
   * - 分辨率 / dpr / 颜色会改变资源本身（高度场尺寸、画布像素数、池底色），
   *   必须走一次重建或重绘，否则要么不生效，要么尺寸对不上。
   */
  function setConfig(patch: WaterConfigInput): void {
    if (disposed) return
    const prev = config
    const next = patchWaterConfig(prev, mode, patch)
    // 逐字段比一遍：props 里 config 常是内联字面量，每次渲染都是新引用，
    // 而 effect 每次渲染都会调到这里。不比较的话「resolution 每次渲染都重建
    // 高度场」会把正在扩散的波纹不停清掉 —— 看起来就是水波永远起不来。
    if (
      next.ripple.damping === prev.ripple.damping &&
      next.ripple.steps === prev.ripple.steps &&
      next.ripple.resolution === prev.ripple.resolution &&
      next.ripple.radius === prev.ripple.radius &&
      next.ripple.dragStrength === prev.ripple.dragStrength &&
      next.ripple.tapStrength === prev.ripple.tapStrength &&
      next.look.refract === prev.look.refract &&
      next.look.caustic === prev.look.caustic &&
      next.look.specular === prev.look.specular &&
      next.look.crest === prev.look.crest &&
      next.look.tint === prev.look.tint &&
      next.look.tintColor === prev.look.tintColor &&
      next.look.dpr === prev.look.dpr &&
      next.look.motion === prev.look.motion &&
      next.ambient.interval[0] === prev.ambient.interval[0] &&
      next.ambient.interval[1] === prev.ambient.interval[1] &&
      next.ambient.strength === prev.ambient.strength
    ) {
      return
    }
    config = next

    const resolutionChanged = config.ripple.resolution !== prev.ripple.resolution
    const dprChanged = config.look.dpr !== prev.look.dpr
    const tintChanged = config.look.tintColor !== prev.look.tintColor
    if (tintChanged) {
      readTheme()
      // 池底色变了：水底缓存与整块画面都得重画
      floorDirty = true
      requestScenePaint()
    }
    if (resolutionChanged || dprChanged) {
      // applySize 内部会重建高度场（按新分辨率）并按新 dpr 重设画布尺寸。
      // 代价是正在扩散的波纹会被清掉 —— 调参时无感，反正用户刚要动参数。
      applySize()
    }
  }

  return {
    splash,
    feed,
    respawnFish() {
      foods.length = 0
      flock.respawn()
    },
    setConfig,
    get config() {
      return config
    },
    debug: import.meta.env.DEV
      ? {
          field: () => field,
          fishes: () => flock.heads,
          foods: () => foods,
          koiCanvas,
          decorCanvas,
          lilies: () => scenery.lilySnapshot,
        }
      : undefined,
    dispose() {
      if (disposed) return
      disposed = true
      cancelAnimationFrame(raf)
      raf = 0
      ro.disconnect()
      io?.disconnect()
      root.removeEventListener('pointermove', onPointerMove)
      root.removeEventListener('pointerdown', onPointerDown)
      root.removeEventListener('pointerleave', onPointerLeave)
      root.removeEventListener('pointercancel', onPointerLeave)
      root.removeEventListener('touchstart', onTouchStart)
      root.removeEventListener('touchmove', onTouchMove)
      root.removeEventListener('touchend', onTouchEnd)
      root.removeEventListener('touchcancel', onTouchEnd)
      document.removeEventListener('visibilitychange', onVisibility)
      sceneCanvas?.removeEventListener('paint', onPaint)
      painter?.dispose()
      content.style.transform = ''
      gl.deleteTexture(texScene)
      gl.deleteTexture(texKoi)
      gl.deleteTexture(texHeight)
      gl.deleteTexture(texDecor)
      gl.deleteProgram(program)
      // 这里刻意**不**调 WEBGL_lose_context：canvas 是 React 渲染的元素，会被下一轮
      // effect 复用，而丢掉的上下文没法在同一块 canvas 上再拿回来（getContext 返回
      // 的还是那个 lost 的实例，之后任何 compile 都失败）。StrictMode 的
      // 挂载→卸载→再挂载正好撞上这一点：第二个实例会稳定地「着色器编译失败」。
      // 资源已经逐个删干净，显卡侧占用的就是这一块 canvas 的上下文，可接受。
      // 只在上下文不可用时兜底清一次画面，避免卸载瞬间闪一帧旧内容。
      if (gl.isContextLost()) gl.clear(gl.COLOR_BUFFER_BIT)
    },
  }
}

/** 'rgb(40 107 102)' / '#286b66' → 0..1 三元组（只用于 tint uniform） */
function parseRgb(value: string, fallback: [number, number, number]): [number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex) {
    const n = parseInt(hex[1], 16)
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
  }
  const nums = value.match(/[\d.]+/g)
  if (nums && nums.length >= 3) {
    return [
      clamp(Number(nums[0]) / 255),
      clamp(Number(nums[1]) / 255),
      clamp(Number(nums[2]) / 255),
    ]
  }
  return fallback
}
