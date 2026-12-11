import type { RefObject } from 'react'
import type { WaterContainerHandle } from '../components/water-container/WaterContainer'

export default function Home({
  pondRef,
}: {
  /** App 里那个 WaterContainer 的命令式句柄（投喂要打到同一个池子上） */
  pondRef: RefObject<WaterContainerHandle | null>
}) {
  return (
    <section className='page'>
      <h1>hello world</h1>
      <div className='home-pond__inner'>
        <h2>一池会动的水</h2>
        <p>
          鼠标划过或点击水面会激起涟漪；鱼会躲开指针。文字可以选中，链接可以点。
        </p>
        <div>
          <button
            type='button'
            className='pond-feed'
            onClick={() => {
              // 一次撒 6 颗：够几条鱼同时吃，又不至于把整池变成一锅粥。
              // 引擎侧有上限（FOOD_MAX），连点也不会堆成一片。
              pondRef.current?.feed(6)
            }}
          >
            投放鱼食
          </button>
        </div>
      </div>

      <div className='cards'>
        <a
          className='card'
          href='https://github.com/bysking'
          target='_blank'
          rel='noreferrer'
        >
          <h2>GitHub</h2>
          <p>开源项目与实验</p>
        </a>
        <a
          className='card'
          href='https://github.com/bysking/bysking-pages'
          target='_blank'
          rel='noreferrer'
        >
          <h2>本站源码</h2>
          <p>React + Vite + GitHub Pages</p>
        </a>
      </div>
    </section>
  )
}
