import type { RefObject } from 'react';
import AmbientAudio from '../components/AmbientAudio';
import type { WaterContainerHandle } from '../components/water-container/WaterContainer';

export default function Home({
  pondRef,
}: {
  /** App 里那个 WaterContainer 的命令式句柄（投喂要打到同一个池子上） */
  pondRef: RefObject<WaterContainerHandle | null>;
}) {
  return (
    <section className='page'>
      {/* 首页才有背景音乐：挂在 Home 里，离开路由时组件卸载会顺手停掉音频 */}
      <AmbientAudio />
      <h1>
        荷塘·
        <span style={{ color: 'red' }}>月</span>·色
      </h1>
      <div className='home-pond__inner' >
        <h2 style={{color: 'gray'}}>
          本作品由 <span style={{ color: 'yellow' }}>b-code Agent & Deepseek-v4.1-flash</span> 完成，参考
          <div>
            
            <a
              target='_blank'
              href='https://html-in-canvas.dev/demos/wishing-pond'
            >
              wishing-pond
            </a>
          </div>
        </h2>
        <p>
          点击划过或点击水面会激起涟漪；鱼会躲开鼠标，可以投喂饲料
        </p>
        <div>
          <button
            type='button'
            className='pond-feed'
            onClick={() => {
              // 一次撒 6 颗：够几条鱼同时吃，又不至于把整池变成一锅粥。
              // 引擎侧有上限（FOOD_MAX），连点也不会堆成一片。
              pondRef.current?.feed(6);
            }}
          >
            投放鱼食
          </button>
        </div>
      </div>
    </section>
  );
}
