/**
 * 水面容器的调参/验证页（只在 dev server 下可用）。
 *
 * 用法：pnpm dev 后打开 http://localhost:5173/dev/water-container-preview.html
 *
 * 三块：
 * 1. 模式切换 auto / live / fallback —— 对比两条渲染路径；
 * 2. 参数滑杆 —— 验 config prop 的热更新（不重建引擎）；
 * 3. window.__pond —— 控制台里可直接读内部状态 / 调 setConfig。
 *
 * 为什么放 dev/：vite 只把根目录 index.html 当产物入口，这里的页面天然不进构建。
 */
import { StrictMode, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import WaterContainer, {
  type WaterContainerHandle,
  type WaterConfigInput,
} from '../src/components/water-container/WaterContainer'
import { supportsHtmlInCanvas } from '../src/components/water-container/engine/html-in-canvas'

/** 一条滑杆：label + 取值范围 + 当前值 + 变化回调 */
function Slider({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  format?: (v: number) => string
  onChange: (v: number) => void
}) {
  return (
    <label className="slider">
      <span className="slider__label">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="slider__value">{format ? format(value) : value.toFixed(2)}</span>
    </label>
  )
}

export default function Demo() {
  const [mode, setMode] = useState<'auto' | 'live' | 'fallback'>('auto')
  const handle = useRef<WaterContainerHandle | null>(null)

  // 调参面板的状态。这里刻意用「平铺的 state + 拼成 config」而不是一个嵌套对象，
  // 因为滑杆需要单独读每一项，拼出来的 config 每次渲染都是新对象 —— 组件对
  // config 的引用变化只走 setConfig 热更新，不会重建引擎（见 WaterContainer 注释）。
  const [damping, setDamping] = useState(0.987)
  const [steps, setSteps] = useState(2)
  const [radius, setRadius] = useState(1)
  const [refract, setRefract] = useState(0.16)
  const [caustic, setCaustic] = useState(0.2)
  const [specular, setSpecular] = useState(0.45)
  const [tint, setTint] = useState(0.85)
  const [motion, setMotion] = useState(1)

  const config: WaterConfigInput = {
    ripple: { damping, steps, radius },
    look: { refract, caustic, specular, tint, motion },
  }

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
          <button
            type="button"
            onClick={() => {
              // 验运行期 setConfig（绕开 React state 直接推给引擎）
              const cur = handle.current
              if (!cur?.config) return
              const r = Number(prompt('damping (0.8~0.999)', String(cur.config.ripple.damping)))
              if (Number.isFinite(r)) cur.setConfig({ ripple: { damping: r } })
            }}
          >
            直接改 damping
          </button>
        </div>
      </div>

      <div className="panel">
        <Slider label="阻尼 damping" value={damping} min={0.8} max={0.999} step={0.001} onChange={setDamping} />
        <Slider label="子步 steps" value={steps} min={1} max={4} step={1} format={(v) => String(v)} onChange={setSteps} />
        <Slider label="水滴半径 radius" value={radius} min={0.2} max={3} step={0.05} onChange={setRadius} />
        <Slider label="折射 refract" value={refract} min={0} max={0.6} step={0.005} onChange={setRefract} />
        <Slider label="焦散 caustic" value={caustic} min={0} max={1.5} step={0.01} onChange={setCaustic} />
        <Slider label="高光 specular" value={specular} min={0} max={2} step={0.01} onChange={setSpecular} />
        <Slider label="水色 tint" value={tint} min={0} max={1.5} step={0.01} onChange={setTint} />
        <Slider label="流速 motion" value={motion} min={0} max={2} step={0.02} onChange={setMotion} />
      </div>

      <WaterContainer mode={mode} apiRef={handle} config={config} height={420} radius={22}>
        <div className="card">
          <h2>把鼠标放进来划一下</h2>
          <p>
            这里是真实的 DOM：文字可以选中，链接可以点。上面的滑杆改的是 config prop，
            拖动能实时看到效果 —— 说明参数是热更新的，没有重建引擎。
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
