import { useRef } from 'react';
import { Link, Route, Routes } from 'react-router';
import About from './pages/About.tsx';
import Home from './pages/Home.tsx';
import NotFound from './pages/NotFound.tsx';
import Nav from './components/Nav.tsx';
import WaterContainer, {
  type WaterContainerHandle,
} from './components/water-container/WaterContainer.tsx';

// 提到模块作用域：组件渲染期间调 new Date() 会被 React Compiler 判为 impure
const YEAR = new Date().getFullYear();

export default function App() {
  // 整页只有一个池子，句柄放在这里，页面里的「投放鱼食」按钮通过 props 拿到它
  const pondRef = useRef<WaterContainerHandle | null>(null);

  return (
    <div>
      <WaterContainer
        mode={'auto'}
        height={"100vh"}
        radius={16}
        ambient={false}
        apiRef={pondRef}
        config={{
        ripple: {
            // /** 阻尼 0.8~0.999：越大波纹活得越久、扩散越远 */
            damping: 0.96,
            // /** 每帧推进的子步数 1~4：越大波传得越快（1 明显偏慢，2 是默认手感） */
            steps: 1,
            // /** 高度场长边格数 64~400：越大涟漪越细腻，CPU 成本约按平方增长 */
            // resolution: 200,
            // /** 水滴半径倍率 0.2~3 */
            radius: 0.4,
            // /** 指针划动激起的水波强度 0~200 */
            // dragStrength: 100,
            // /** 点击激起的水波强度 0~200 */
            // tapStrength: number
        },
        look: {
            // /** 折射强度 0~0.6（uv 单位）：0 = 水面不扭曲水底 */
            // refract: number
            // /** 焦散（水下光网）强度 0~1.5 */
            // caustic: number
            // /** 高光强度 0~2 */
            // specular: number
            // /** 波峰亮边强度 0~2（fallback 模式下涟漪主要靠它可见） */
            // crest: number
            // /** 水体染色强度 0~1.5 */
            // tint: number
            // /** 水体颜色，覆盖 CSS 变量 --wc-tint。支持 '#286b66' / 'rgb(40 107 102)' */
            // tintColor?: string
            // /** 渲染 dpr 上限 1~3：低端设备调 1.25 能省一半像素 */
            // dpr: number
            // /** 视觉时间流速 0~2：0 = 完全静止（波纹仍会扩散，只是不推进动画时钟） */
            // motion: number
        }
      }}>
        <div className='app'>
          {/* 覆盖层特效：独立于 React 树挂到 body 上，pointer-events:none 不挡交互 */}

          <header className='site-header'>
            <Link to='/' className='brand'>
              bysking
            </Link>
            <Nav />
          </header>

          <main className='site-main'>
            <Routes>
              <Route path='/' element={<Home pondRef={pondRef} />} />
              <Route path='/about' element={<About />} />
              {/* 404 兜底：必须放在最后，否则会吞掉后面的路由 */}
              <Route path='*' element={<NotFound />} />
            </Routes>
          </main>

          <footer className='site-footer'>
            <span>© {YEAR} bysking</span>
          </footer>
        </div>
      </WaterContainer>
    </div>
  );
}
