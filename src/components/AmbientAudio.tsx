import { useEffect, useRef, useState } from 'react'

/**
 * 首页背景音乐：进入时先问一句，同意才播。
 *
 * 为什么必须先问：浏览器禁止**没有用户手势**的有声自动播放（Chrome/Safari 都一样），
 * 直接 `audio.play()` 会抛 NotAllowedError。而询问里的那次点击本身就是合法手势 ——
 * 所以「先问再播」不只是礼貌，它是绕过自动播放限制的**唯一可靠办法**。
 *
 * 不同意的人不应该被第二次打扰，也不该继续占带宽：选择会记在 sessionStorage 里，
 * 同一次访问内不再问（用 session 而不是 localStorage：下次打开页面还是该问一次）。
 */

const TRACK = 'evening porch.mp3'
const CHOICE_KEY = 'bysking:sound-choice'

/** 站内资源必须拼上 Vite 的 base：仓库页部署在 /<repo>/ 子路径下，绝对路径会 404 */
function trackUrl(): string {
  return `${import.meta.env.BASE_URL}${TRACK}`
}

type Choice = 'playing' | 'muted' | 'asking'

/**
 * 读上次的选择。同一次会话内已经选过就别再问一遍。
 *
 * 用 sessionStorage 而不是 localStorage：下次打开页面还是该问一次，
 * 而不是永久静音/永久自动播。
 *
 * 直接读会抛异常的场景（Safari 无痕模式、被策略禁用存储）一律当作「还没选过」，
 * 不能因为读存储失败就让整块 UI 崩掉。
 */
function readSavedChoice(): Choice {
  try {
    const saved = sessionStorage.getItem(CHOICE_KEY)
    if (saved === 'playing' || saved === 'muted') return saved
  } catch {
    // 读不到就当没选过
  }
  return 'asking'
}

function saveChoice(choice: Choice): void {
  try {
    sessionStorage.setItem(CHOICE_KEY, choice)
  } catch {
    // 存不进去无所谓：本次会话内组件自己还持有 state
  }
}

export default function AmbientAudio() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  // 在初始化器里读，而不是放进 effect 再 setState —— 后者会多一轮渲染，
  // 也违反 React Compiler 的 set-state-in-effect 规则。
  const [choice, setChoice] = useState<Choice>(readSavedChoice)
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
      saveChoice('playing')
      setBlocked(false)
    } catch (error) {
      // 走到这里通常是「手势丢失」或音频格式不被支持。
      // 不要静默失败：用户同意了却听不到，得有办法知道发生了什么。
      console.warn('[ambient-audio] 播放被拒绝', error)
      setBlocked(true)
      setChoice('muted')
      saveChoice('muted')
    }
  }

  function mute(): void {
    audioRef.current?.pause()
    setChoice('muted')
    saveChoice('muted')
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
