import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPond, type PondHandle, type PondMode } from './engine/pond'
import type { WaterConfigInput } from './engine/config'
import {
  mountDrawable,
  supportsHtmlInCanvas,
  unmountDrawable,
} from './engine/html-in-canvas'
import './water-container.css'

export type { WaterConfigInput, WaterRippleConfig, WaterLookConfig } from './engine/config'

export interface WaterContainerHandle {
  /** 在容器坐标（CSS px）激起一圈涟漪 */
  splash(x: number, y: number, strength?: number): void
  /**
   * 投放饲料：不传坐标就在水面随机撒一把，鱼会自己游过去吃。
   * 返回实际投放的颗数（池子里有上限，满了会返回 0）。
   */
  feed(count?: number): number
  /** 把所有鱼换到随机位置（鱼停在一个地方时用得上） */
  respawnFish(): void
  /**
   * 运行期热更新参数（只传要改的项）。
   * 适合「滑杆拖动实时看效果」这种场景；传 props.config 则是声明式。
   */
  setConfig(patch: WaterConfigInput): void
  /** 当前生效的完整配置（含默认值），调参面板可以读它初始化 */
  readonly config: PondHandle['config'] | null
  /** 仅 dev 构建下存在：调参页/控制台读内部状态用 */
  readonly debug?: PondHandle['debug']
}

export interface WaterContainerProps {
  children: ReactNode
  /**
   * 渲染模式：
   * - 'auto'（默认）：支持 HTML-in-Canvas 就走 live（内容沉到真的水下，有折射），
   *   否则降级成叠光模式；
   * - 'live'：优先 live（探测不到能力时仍会降级，不会白屏）；
   * - 'fallback'：强制叠光模式（看降级效果，或在低端设备上省一点 GPU 时用）。
   */
  mode?: 'auto' | PondMode
  /** 容器高度。必须有确定尺寸，否则 canvas 量不到大小 */
  height?: number | string
  /** 圆角，水面和内容一起裁切 */
  radius?: number | string
  /** 关掉「无操作时也偶尔丢水滴」的自动涟漪 */
  ambient?: boolean
  /**
   * 水波参数（只写想改的项，其余走默认值）。
   *
   * 变了会通过 setConfig 热更新，**不会重建引擎** —— 所以拿它接滑杆也没问题。
   * 唯一例外是 ripple.resolution 和 look.dpr：它们会重建高度场 / 画布，
   * 正在扩散的波纹会被清掉。
   */
  config?: WaterConfigInput
  className?: string
  /** 命令式接口：业务里想主动激起水花时用 */
  apiRef?: { current: WaterContainerHandle | null }
}

/**
 * 水面容器：把 children 放进一池会动的水里。
 *
 * 两套渲染路径共用同一份「涟漪高度场 + 鱼群」：
 *
 * - **live**：HTML-in-Canvas。children 的真实 DOM 由 canvas 接管绘制，WebGL 把它
 *   当水底做折射，鱼在水里游、划动鼠标激起真的水波 —— 而点击、输入、选中仍然
 *   落在真实 DOM 上（`layoutsubtree` 保证命中测试与可访问性）。
 * - **fallback**：普通叠加。children 照常渲染，WebGL 画布用 screen 混合叠在上面
 *   只加光（水面亮丝 + 涟漪 + 鱼的亮色块），不碰内容像素 —— 和 src/fx 那套覆盖层
 *   同一条约定，所以文字永远不会被洗掉。
 *
 * 为什么必须有降级：HTML-in-Canvas 目前只有 Chrome 157+ 默认开启
 * （Chromium 147~156 要开 chrome://flags/#canvas-draw-element，Safari/Firefox 都
 * 没有实现），所以不能只有一条路径 —— 降级丢的是视觉，不是功能。
 *
 * 关于 DOM 搬移（live 模式的核心难点）：`drawElementImage` 只能画 canvas 的
 * drawable 直接子元素，所以 children 必须真的被搬进 canvas。React 不知道这件事，
 * 因此每次卸载/降级都必须把它**搬回 React 以为它所在的那个位置**（slot），否则
 * React 会以为自己还在、而用户什么都看不到（内容凭空消失）。见 cleanup 里的
 * slot.appendChild。
 */
export default function WaterContainer({
  children,
  mode = 'auto',
  height = 360,
  radius = 20,
  ambient = true,
  config,
  className,
  apiRef,
}: WaterContainerProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const slotRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const sceneCanvasRef = useRef<HTMLCanvasElement>(null)
  const waterCanvasRef = useRef<HTMLCanvasElement>(null)
  /** 引擎实例。用 ref 持有：config 变化要调它的 setConfig，而不是重建它 */
  const pondRef = useRef<PondHandle | null>(null)

  // 首屏就定下来，否则会先按 fallback 建一遍引擎再拆掉重建。
  // 能力检测只读 CanvasRenderingContext2D.prototype，纯读无副作用，可以放初始化里。
  const supported = useMemo(() => mode !== 'fallback' && supportsHtmlInCanvas(), [mode])
  // 引擎发现 drawElementImage 实际不干活时（浏览器声称支持但被策略禁用），
  // 由这里把它关掉 —— 这是「外部系统的反馈」，渲染期推不出来。
  const [degraded, setDegraded] = useState(false)
  const htmlInCanvas = supported && !degraded

  useEffect(() => {
    const root = rootRef.current
    const slot = slotRef.current
    const content = contentRef.current
    const waterCanvas = waterCanvasRef.current
    const sceneCanvas = sceneCanvasRef.current
    if (!root || !slot || !content || !waterCanvas) return

    const useScene = htmlInCanvas && sceneCanvas !== null
    // live：把内容搬进 canvas 当水底。必须在 React 提交之后搬 —— canvas 是命令式
    // 接管的区域，不归 React 管。
    if (useScene && sceneCanvas) mountDrawable(sceneCanvas, content)

    const pond = createPond({
      root,
      content,
      waterCanvas,
      sceneCanvas: useScene ? sceneCanvas : null,
      mode: useScene ? 'live' : 'fallback',
      ambient,
      onDegrade: () => {
        // 浏览器声称支持、但 drawElementImage 实际不干活（被策略禁用等）。
        // 不能在这里直接搬节点：内容还在 canvas 里时它会「消失」，得让 React
        // 重新渲染成 fallback 结构（cleanup 负责把节点还回去）。
        if (useScene) setDegraded(true)
      },
    })
    pondRef.current = pond

    if (!pond && useScene) {
      // 着色器起不来：同理，内容压在 canvas 里会直接看不见，先切回叠光模式
      setDegraded(true)
    }
    if (apiRef) {
      apiRef.current = pond
        ? {
            splash: pond.splash,
            feed: pond.feed,
            respawnFish: pond.respawnFish,
            setConfig: pond.setConfig,
            // 必须用 getter：写成 `config: pond.config` 会把创建那一刻的值快照下来，
            // 之后 setConfig 改了引擎内部的配置，外面读到的还是旧的（调参面板会「拖了不动」）
            get config() {
              return pond.config
            },
            debug: pond.debug,
          }
        : // 库降级成纯内容时也把接口留出来（空实现），调用方不用到处判空
          {
            splash: () => {},
            feed: () => 0,
            respawnFish: () => {},
            setConfig: () => {},
            config: null,
            debug: undefined,
          }
    }

    return () => {
      pond?.dispose()
      pondRef.current = null
      if (apiRef) apiRef.current = null
      if (sceneCanvas) {
        unmountDrawable(sceneCanvas, content)
        sceneCanvas.removeAttribute('content')
        sceneCanvas.removeAttribute('layoutsubtree')
      }
      // 关键一步：把内容放回 React 认为它所在的位置（slot）。
      // 少了这一步，切模式/卸载后 React 以为自己还挂在那儿，实际节点已经丢了。
      if (content.parentElement !== slot) slot.appendChild(content)
    }
    // config 刻意不在依赖里：它是要"同步给引擎的值"，不是"要重建引擎的原因"。
    // 重建会丢掉正在扩散的波纹，还会让 StrictMode 多挂一次 —— 见下面那个 effect。
  }, [htmlInCanvas, ambient, apiRef])

  /**
   * 参数热更新。
   *
   * 刻意不把 config 放进上面那个建引擎的 effect：config 经常是内联对象字面量
   * （`config={{ ripple: { damping: 0.99 } }}`），每次渲染都是新引用，进了依赖数组
   * 就等于「每次渲染重建引擎」—— 波纹被清空、StrictMode 下还要多挂一次。
   * 这里只把值推给已有引擎，引擎原地改配置（内部还会比一遍字段，值没变就直接返回）。
   *
   * 依赖里带 htmlInCanvas：切模式会重建引擎（两种模式的 DOM 结构不同），
   * 新引擎是从默认值起来的，必须把同一份 config 再推一次，否则切换后参数被重置。
   */
  useEffect(() => {
    if (config) pondRef.current?.setConfig(config)
  }, [config, htmlInCanvas])

  return (
    <div
      ref={rootRef}
      className={`water-container${className ? ` ${className}` : ''}`}
      data-mode={htmlInCanvas ? 'live' : 'fallback'}
      style={{
        height: typeof height === 'number' ? `${height}px` : height,
        borderRadius: typeof radius === 'number' ? `${radius}px` : radius,
      }}
    >
      {/* live 模式下 children 被搬进这块 canvas 作为水底 */}
      <canvas ref={sceneCanvasRef} className="water-container__scene" aria-hidden="true" />

      {/* slot：内容在 React 树里的「原位」。live 模式下内容会被搬走，卸载时搬回来 */}
      <div ref={slotRef} className="water-container__slot">
        <div ref={contentRef} className="water-container__content">
          {children}
        </div>
      </div>

      {/* 水：live 模式是整块画面，fallback 模式是只加光的叠加层 */}
      <canvas ref={waterCanvasRef} className="water-container__water" aria-hidden="true" />
    </div>
  )
}
