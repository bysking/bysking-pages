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
import { FishFlock } from './fish'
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
import { WATER_FRAGMENT } from './water-shader'

/** 画布类纹理的单元分配：改这里也要改下面三行 uniform1i */
const UNIT_SCENE = 0
const UNIT_KOI = 1
const UNIT_HEIGHT = 2

const UNIFORM_NAMES = [
  'uScene',
  'uKoi',
  'uHeight',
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
    koiCanvas: HTMLCanvasElement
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
    }
    gl.useProgram(program)
    gl.uniform1i(uniforms.uScene, UNIT_SCENE)
    gl.uniform1i(uniforms.uKoi, UNIT_KOI)
    gl.uniform1i(uniforms.uHeight, UNIT_HEIGHT)
    // 两张「画布类」纹理都要翻 Y：WebGL 贴图的 (0,0) 在左下角，而 canvas 的第 0 行
    // 在顶部。高度场的第 0 行同样是容器顶部，一起翻过来，采样代码就能统一写 vUv。
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    // 高度场宽度不保证是 4 的倍数，默认的 4 字节对齐会把每一行错开
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.clearColor(0, 0, 0, 0)
  } catch (error) {
    console.warn('[water-container] 水面着色器初始化失败，已降级', error)
    return null
  }
  const { program, uniforms, bindQuad, texScene, texKoi, texHeight } = res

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

    const grid = rippleGridSize(width, height, config.ripple.resolution)
    if (grid.w !== field.width || grid.h !== field.height) {
      field = new RippleField(grid.w, grid.h)
    } else {
      field.reset()
    }

    flock.resize(width, height)
    fishTimers = flock.heads.map(() => Math.random() * 2)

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

  function onPointerMove(event: PointerEvent): void {
    const { x, y } = localPoint(event)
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

  function onPointerDown(event: PointerEvent): void {
    const { x, y } = localPoint(event)
    if (x < 0 || y < 0 || x > size.width || y > size.height) return
    // 点击：一颗明显的水滴（半径也比划过时大）
    splash(x, y, config.ripple.tapStrength, 1.7)
  }

  function onPointerLeave(): void {
    pointerInside = false
    hoverGlow = 0
    lastDropX = Number.NaN
    lastDropY = Number.NaN
    flock.setPointer(-1e4, -1e4, false)
  }

  // 监听挂在容器根元素上：live 模式下内容在 canvas 内部，事件照样冒泡到这里
  root.addEventListener('pointermove', onPointerMove, { passive: true })
  root.addEventListener('pointerdown', onPointerDown, { passive: true })
  root.addEventListener('pointerleave', onPointerLeave)
  root.addEventListener('pointercancel', onPointerLeave)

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
    if (!reducedMotion) flock.update(dt, time)
    flock.setPointer(hoverX, hoverY, pointerInside && hoverGlow > 0.05)

    if (!koiCtx) return
    koiCtx.setTransform(1, 0, 0, 1, 0, 0)
    koiCtx.clearRect(0, 0, koiCanvas.width, koiCanvas.height)
    flock.draw(koiCtx, time)

    if (reducedMotion) return
    // 鱼自己也会推开一点水：一个合格的池子不该只在人碰它时才动
    const heads = flock.heads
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
    setConfig,
    get config() {
      return config
    },
    debug: import.meta.env.DEV
      ? {
          field: () => field,
          fishes: () => flock.heads,
          koiCanvas,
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
      document.removeEventListener('visibilitychange', onVisibility)
      sceneCanvas?.removeEventListener('paint', onPaint)
      painter?.dispose()
      content.style.transform = ''
      gl.deleteTexture(texScene)
      gl.deleteTexture(texKoi)
      gl.deleteTexture(texHeight)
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
