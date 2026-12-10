import WaterContainer from '../components/water-container/WaterContainer'

export default function Home() {
  return (
    <section className="page">
      <h1>bysking</h1>
      <p className="lead">前端 / 全栈，喜欢把东西拆开看它是怎么跑起来的。</p>

      {/* 水面容器：children 是真的 DOM，放进水里后仍然是可交互的节点 */}
      <WaterContainer
        className="home-pond"
        height={320}
        radius={18}
        // 参数只写想改的项：水面更平静一点，焦散淡一些，别抢正文的注意力
        config={{
          ripple: { damping: 0.984, dragStrength: 26 },
          look: { caustic: 0.15, specular: 0.38 },
        }}
      >
        <div className="home-pond__inner">
          <h2>一池会动的水</h2>
          <p>鼠标划过或点击水面会激起涟漪；鱼会躲开指针。文字可以选中，链接可以点。</p>
        </div>
      </WaterContainer>

      <div className="cards">
        <a className="card" href="https://github.com/bysking" target="_blank" rel="noreferrer">
          <h2>GitHub</h2>
          <p>开源项目与实验</p>
        </a>
        <a
          className="card"
          href="https://github.com/bysking/bysking-pages"
          target="_blank"
          rel="noreferrer"
        >
          <h2>本站源码</h2>
          <p>React + Vite + GitHub Pages</p>
        </a>
      </div>
    </section>
  )
}
