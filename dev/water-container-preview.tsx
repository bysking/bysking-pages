/**
 * 水面容器的调参/验证页（只在 dev server 下可用）。
 *
 * 用法：pnpm dev 后打开 http://localhost:5173/dev/water-container-preview.html
 *
 * 页面顶部按钮：
 * - 模式 auto / live / fallback：对比两条渲染路径；
 * - 溅水：调 handle.splash()，验命令式接口。
 *
 * 控制台里有 window.__pond（apiRef）：可以看到鱼的位置、涟漪场尺寸，
 * 也可以手动 splash() 观察波形的扩散与衰减。
 *
 * 为什么放 dev/：vite 只把根目录 index.html 当产物入口，这里的页面天然不进构建。
 */
import { StrictMode, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import WaterContainer, {
  type WaterContainerHandle,
} from '../src/components/water-container/WaterContainer'
import { supportsHtmlInCanvas } from '../src/components/water-container/engine/html-in-canvas'

export default function Demo() {
  const [mode, setMode] = useState<'auto' | 'live' | 'fallback'>('auto')
  const handle = useRef<WaterContainerHandle | null>(null)

  // 调试钩子：控制台里读内部状态用（这个文件不进产物）
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>).__pond = handle
  }, [handle])

  return (
    <>
      <div>
        <h1>水面容器</h1>
        <div className="bar">
          <span>HTML-in-Canvas: {supportsHtmlInCanvas() ? '可用' : '不可用（会降级）'}</span>
          {(['auto', 'live', 'fallback'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={mode === m ? 'on' : ''}
              onClick={() => setMode(m)}
            >
              {m}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              // 在容器中间主动溅一次：验 apiRef 这条命令式接口
              const el = document.querySelector('.water-container')
              if (!el) return
              const r = el.getBoundingClientRect()
              handle.current?.splash(r.width / 2, r.height / 2, 60)
            }}
          >
            溅水
          </button>
        </div>
      </div>

      <WaterContainer mode={mode} apiRef={handle} height={420} radius={22}>
        <div className="card">
          <h2>把鼠标放进来划一下</h2>
          <p>
            这里是真实的 DOM：文字可以选中，链接可以点。水面上的涟漪由高度场计算，
            鼠标靠近鱼时鱼会躲开。
          </p>
          <p>
            <a
              href="https://html-in-canvas.dev/demos/wishing-pond/"
              target="_blank"
              rel="noreferrer"
            >
              参考效果
            </a>
          </p>
        </div>
      </WaterContainer>

      <WaterContainer mode={mode} height={260} radius={16} ambient={false}>
        <div className="card">
          <h2>第二个实例</h2>
          <p>同一时间多个实例：每个实例都有自己的 WebGL 上下文、涟漪场和鱼群。</p>
        </div>
      </WaterContainer>
    </>
  )
}

createRoot(document.getElementById('app')!).render(
  <StrictMode>
    <Demo />
  </StrictMode>,
)
