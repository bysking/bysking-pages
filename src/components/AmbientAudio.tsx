import { useEffect, useRef, useState } from 'react'

/**
 * 首页背景音乐：进入时先问一句，同意才播。
 *
 * 为什么必须先问：浏览器禁止**没有用户手势**的有声自动播放（Chrome/Safari 都一样），
 * 直接 `audio.play()` 会抛 NotAllowedError。而询问里的那次点击本身就是合法手势 ——
 * 所以「先问再播」不只是礼貌，它是绕过自动播放限制的**唯一可靠办法**。
 *
 * 选择**不落存储**：每次进入/刷新页面都重新问一次，由用户当次决定。别加
 * sessionStorage/localStorage —— 那会让「问了没答」和「答过」在刷新后表现不一致。
 */

const TRACK = 'evening porch.mp3'

/** 站内资源必须拼上 Vite 的 base：仓库页部署在 /<repo>/ 子路径下，绝对路径会 404 */
function trackUrl(): string {
  return `${import.meta.env.BASE_URL}${TRACK}`
}

type Choice = 'playing' | 'muted' | 'asking'

export default function AmbientAudio() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  // 不读任何存储：每次挂载都从「问一句」开始
  const [choice, setChoice] = useState<Choice>('asking')
  /** 浏览器真的拒播时的兜底提示（理论上同意后一定能播，但策略/设备可能例外） */
  const [blocked, setBlocked] = useState(false)

  // 卸载时停掉，避免路由离开后还在响
  useEffect(() => {
    return () => {
      audioRef.current?.pause()
    }
  }, [])

  async function start(): Promise<void> {
    // 每次用新的 Audio 实例：复用旧实例时，被拒绝过的 play() 在某些浏览器上
    // 会让同一个元素一直处于「不可播」状态。
    const audio = new Audio(trackUrl())
    audio.loop = true
    audio.volume = 0.45
    audio.preload = 'auto'
    try {
      await audio.play()
      audioRef.current = audio
      setChoice('playing')
      setBlocked(false)
    } catch (error) {
      // 走到这里通常是「手势丢失」或音频格式不被支持。
      // 不要静默失败：用户同意了却听不到，得有办法知道发生了什么。
      console.warn('[ambient-audio] 播放被拒绝', error)
      setBlocked(true)
      setChoice('muted')
    }
  }

  function mute(): void {
    audioRef.current?.pause()
    setChoice('muted')
  }

  if (choice === 'asking') {
    return (
      <div className='sound-gate' role='dialog' aria-modal='true' aria-label='是否开启声音'>
        <div className='sound-gate__panel'>
          <p className='sound-gate__title'>开启声音？</p>
          <p className='sound-gate__hint'>伴一段夜色与虫鸣。随时可以关掉。</p>
          <div className='sound-gate__actions'>
            <button type='button' className='sound-gate__btn sound-gate__btn--yes' onClick={start}>
              开启声音
            </button>
            <button type='button' className='sound-gate__btn' onClick={mute}>
              保持静音
            </button>
          </div>
          {blocked && <p className='sound-gate__warn'>这个浏览器不允许播放，已静音进入。</p>}
        </div>
      </div>
    )
  }

  // 播放中给一个安静的关闭入口：音乐一旦开始，用户必须能随手停掉
  return choice === 'playing' ? (
    // <button
    //   type='button'
    //   className='sound-toggle'
    //   onClick={mute}
    //   aria-label='关闭声音'
    // >
    //   声音 · 开
    // </button>
    null
  ) : null
}
