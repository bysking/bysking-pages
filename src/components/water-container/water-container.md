在当前目录实现一个水面组件，效果参考 https://html-in-canvas.dev/demos/wishing-pond/

1.是一个容器组件，支持传入children子组件
2.容器组件支持html-in-canvas 和 降级两种模式
3.针对内部子组件，会渲染一个水面层，鼠标点击或者滑动能激起水波，扩散与衰减全在
4.里面有鱼儿游动，鼠标触碰鱼儿会躲避

---

## 实现说明

组件在 `src/components/water-container/`：

```
WaterContainer.tsx      React 组件（外壳 + 模式探测 + 生命周期 + DOM 搬移）
water-container.css     两种模式的样式与自定义属性
engine/
  pond.ts               引擎：串起 内容 / 鱼 / 涟漪 / 水 的一帧，两种模式只差最后一步合成
  water-shader.ts       水面 shader（一个 uUseScene 分支服务两种模式）
  ripples.ts            涟漪高度场（离散波动方程 + 阻尼），CPU 侧
  fish.ts               鱼群：游荡 / 躲指针 / 2D canvas 画身体
  html-in-canvas.ts     WICG HTML-in-Canvas 用到的三个原语的薄封装
  gl.ts                 极简 WebGL 封装（program / texture / 全屏 quad）
```

调参页：`pnpm dev` 后打开 http://localhost:5173/dev/water-container-preview.html
（切换 auto / live / fallback，控制台里有 `window.__pond` 可读内部状态）。

### 用法

```tsx
<WaterContainer height={420} radius={22}>
  <div className="your-card">真实的 DOM，可以点、可以选</div>
</WaterContainer>
```

| prop      | 说明                                                                 |
| --------- | -------------------------------------------------------------------- |
| `mode`    | `auto`（默认）/ `live` / `fallback`，见下                             |
| `height`  | 必须有确定高度，否则 canvas 量不到尺寸                                |
| `radius`  | 圆角，水面和内容一起裁切                                              |
| `ambient` | 关掉「无操作时自动丢水滴」（默认开）                                  |
| `apiRef`  | `{ current: { splash(x, y, strength) } }`，业务里主动激起水花         |

自定义属性可以在使用处覆盖：`--wc-floor` / `--wc-floor-edge` / `--wc-tint` / `--wc-overlay`。

### 两种模式

**live（HTML-in-Canvas）**：`children` 的真实 DOM 被搬进 canvas，由 `drawElementImage`
画进像素缓冲当水底；WebGL 对它做折射 + 色散 + 鱼影合成，整块画面由 WebGL 输出。
点击、输入、选中仍然落在真实 DOM 上（`layoutsubtree` / `content="drawable"` 保证命中
测试和可访问性 —— 参考页的按钮能点、文字能选，靠的就是这一条）。

**fallback**：内容是普通 DOM，WebGL 画布用 `mix-blend-mode: screen` 叠在上面**只加光**
（水面亮丝 + 涟漪 + 鱼的亮色块），不碰内容像素。和 `src/fx` 那套覆盖层同一条约定：
shader 只输出光、不写底色，黑像素在 screen 下等价于透明，所以文字永远不会被洗掉。

降级是**逐级**的，任何一级失败都不会白屏：

1. 不支持 `drawElementImage`（Safari / Firefox / 老 Chrome）→ 一开始就走 fallback；
2. 声称支持但实际不干活（被策略禁用）→ 连续 3 次画失败后切 fallback；
3. WebGL 起不来（老设备 / 显卡黑名单）→ 切纯内容，组件退化成一个普通容器。

### 水波（需求 3）

`engine/ripples.ts` 里是一个离散波动方程的高度场：

```
next[i] = (left + right + up + down) / 2 - prev[i]   // 再乘阻尼
```

两个缓冲区交替，波会自己往外跑、自己衰减、互相干涉、在池壁上反弹 —— 不是预先画好的
环形贴图。每帧跑 2 个子步（1 步波速明显偏慢）。

每帧把高度场量化成一张 `LUMINANCE` 纹理传给 shader，`INTER_LINEAR` 采样后做中心差分
得到梯度，梯度同时驱动三件事：**折射**（采样坐标偏移）、**高光**（法线对齐视线时）、
**波峰亮边**。所以点击/划动激起水波这件事完全在数据层完成，UI 层不用参与。

长边固定 200 格：一帧两次 step 实测 0.11ms，滚轮/触摸连划也不会掉帧。

### 鱼（需求 4）

位置和朝向在 CPU 上算，身体用 2D canvas 画成一张透明图层当纹理喂给水面 shader，于是
鱼也有折射和暗影（看起来在水面之下、水底之上）。

行为：慢速游荡 + 避开边界 + **指针靠近时朝背离方向转并短时提速**（只转向不加速会像在
原地打转）。实测把指针按在鱼身上，1.5s 内逃开约 80px。

身体是**解析式摆动**而不是轨迹带：沿鱼长取 12 个采样点，横向偏移
`sin(phase - t*k) * len * 0.17 * t^1.6` —— 头部几乎笔直、尾巴甩得最开，波峰从前往后跑。
不用历史轨迹的原因是轨迹要按弧长重采样，而容器挂载瞬间尺寸是 1×1，早期采到的点间距
只有几 px，容器变大后会拉成一条几百 px 的怪影。

### 一个必须知道的坑：DOM 搬移

`drawElementImage` 只能画 canvas 的 drawable **直接子元素**，所以 live 模式下 children
真的被搬进了 canvas。React 不知道这件事，因此：

- 卸载 / 降级时必须把它搬回 React 以为它所在的位置（`.water-container__slot`），否则
  React 以为自己还挂着、用户却什么都看不到；
- 绝不能对内容元素写 `opacity: 0` / `display: none` 来「隐藏」它 —— 那会让
  `drawElementImage` 画出来的像素也是透明的。它看不见是因为 canvas 不绘制子元素。

这两点在 `WaterContainer.tsx` 的 cleanup 和 `water-container.css` 里都有注释。

### 每个实例一个 WebGL 上下文

浏览器同时存在的 WebGL 上下文数量有限（约 8~16 个）。一个容器就是一块画布，所以**不要
在长列表里放几十个**。`pond.dispose()` 里刻意没有调 `WEBGL_lose_context`（canvas 会被
React 复用，而丢掉的上下文没法在同一块 canvas 上再拿回来，StrictMode 下第二个实例会稳定
地「着色器编译失败」）。
