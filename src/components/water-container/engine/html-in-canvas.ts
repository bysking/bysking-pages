/**
 * HTML-in-Canvas：把容器里的真实 DOM 画进 canvas 的像素缓冲。
 *
 * 这是「水底就是真内容」的 live 模式所依赖的 API（WICG 提案：Chrome 157+ 默认开启，
 * Chromium 147~156 需要 chrome://flags/#canvas-draw-element，Safari/Firefox 未实现）。
 *
 * 三个原语都做了拼写兼容，因为提案在改名：
 * - `layoutsubtree`（旧）/ `content="drawable"`（Chrome 157+）挂在 canvas 上，
 *   让子元素参与布局和命中测试但不自己绘制；
 * - 被画的子元素要带 `drawable` 属性（Chrome 157+ 起要求）；
 * - `paint` 事件告诉你子元素的渲染变了，此时重画；首帧要手动 `requestPaint()`，
 *   因为「没有变化」时事件不会来。
 *
 * 两个容易踩的点：
 *
 * 1) **能力检测只查 `CanvasRenderingContext2D.prototype`**。`drawElementImage` 是
 *    原型上的方法，而画布实例上的 `requestPaint` 即使不存在也能读成 undefined ——
 *    两个一起查会得到假阴性。
 *
 * 2) **命中测试与绘制位置必须一致**。canvas 的 `layoutsubtree` 子元素参与命中测试，
 *    但位置用的是它在文档流里的盒子；`drawElementImage(element, x, y)` 却是把它画到
 *    指定的位置。两者不一致时，用户点到的就是空气。我们让内容元素始终铺满 canvas
 *    （它在文档流里的位置就是画面位置），因此不需要任何修正 —— 见
 *    water-container.css 里 live 模式内容层的定位。
 */

/** 本仓库用到的最小类型补齐（TS 的 DOM lib 还没有这个提案） */
interface DrawableContext extends CanvasRenderingContext2D {
  drawElementImage?: (
    element: Element,
    dx: number,
    dy: number,
    dw?: number,
    dh?: number,
  ) => DOMMatrix | undefined
}

interface PaintableCanvas extends HTMLCanvasElement {
  requestPaint?: () => void
}

/** 浏览器是否支持 HTML-in-Canvas */
export function supportsHtmlInCanvas(): boolean {
  if (typeof CanvasRenderingContext2D === 'undefined') return false
  return (
    typeof (CanvasRenderingContext2D.prototype as DrawableContext).drawElementImage === 'function'
  )
}

/**
 * 把 canvas 标记成「drawable 容器」，并把内容元素挪进去。
 *
 * 必须在内容元素已经渲染出来之后调用（否则 appendChild 的是一批还没挂载的节点）。
 * 两个属性都设：新老 Chrome 的拼写不同，多设一个没有副作用。
 */
export function mountDrawable(canvas: HTMLCanvasElement, content: HTMLElement): void {
  canvas.setAttribute('content', 'drawable')
  canvas.setAttribute('layoutsubtree', '')
  content.setAttribute('drawable', '')
  if (content.parentElement !== canvas) canvas.appendChild(content)
}

/**
 * 从 canvas 里把内容元素拿出来。
 * 卸载/降级时必须调，否则 canvas 被移除时 children 会跟着一起消失。
 */
export function unmountDrawable(canvas: HTMLCanvasElement, content: HTMLElement): void {
  content.removeAttribute('drawable')
  content.style.transform = ''
  if (content.parentElement === canvas) canvas.removeChild(content)
}

export interface DrawablePainter {
  /**
   * 把内容画到 (dx, dy)（canvas 的 CSS px 坐标，即容器左上角为 0,0）。
   * 返回需要写到 content.style.transform 的值；失败返回 null（调用方据此降级）。
   */
  paint(ctx: CanvasRenderingContext2D, dx?: number, dy?: number): string | null
  /** 请求浏览器重绘子元素并派发 paint 事件 */
  requestPaint(): void
  dispose(): void
}

export function createDrawablePainter(
  canvas: HTMLCanvasElement,
  content: HTMLElement,
): DrawablePainter {
  let applied: string | null = null

  function paint(ctx: CanvasRenderingContext2D, dx = 0, dy = 0): string | null {
    const drawable = ctx as DrawableContext
    if (typeof drawable.drawElementImage !== 'function') return null
    const w = content.offsetWidth
    const h = content.offsetHeight
    if (w < 1 || h < 1) return null
    try {
      // 契约：drawElementImage 会应用当前 CTM，且 dx/dy/dw/dh 以 CSS px 为单位
      // （canvas.width 已经是 设备像素 = CSS px × dpr，浏览器内部再乘 dpr）。
      // 所以这里保持单位变换并把目标尺寸显式传进去：不传的话是「保持元素原有
      // 屏幕尺寸」，而我们要的是「铺满 canvas」。
      drawable.drawElementImage(content, dx, dy, w, h)
    } catch (error) {
      // 单个元素画失败（比如内部有跨域图片）不该让整帧黑掉
      console.warn('[water-container] drawElementImage 失败', error)
      return null
    }
    // 内容始终铺满 canvas，它的文档流位置和画面位置重合，按理不需要修正。
    // 但仍然写一次 transform：Chrome 155+ 的命中测试跟着「绘制位置」走，而某些
    // 中间版本走的是 DOM 位置；显式写回调方给的值能让两者一致，代价只是一次赋值。
    const next = dx === 0 && dy === 0 ? '' : `translate(${dx}px, ${dy}px)`
    if (next !== applied) {
      applied = next
      if (next) content.style.transform = next
      else content.style.transform = ''
    }
    return next === '' ? 'none' : next
  }

  return {
    paint,
    requestPaint() {
      ;(canvas as PaintableCanvas).requestPaint?.()
    },
    dispose() {
      content.style.transform = ''
      applied = null
    },
  }
}
