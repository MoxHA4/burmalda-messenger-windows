import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Icon } from './components'
import './styles/share-viewer.css'

export const SHARE_FULLSCREEN_IDLE_MS = 2000

type Props = {
  videoRef: RefObject<HTMLVideoElement | null>
  label: string
  audio?: ReactNode
}

/**
 * Inline remote screen-share player. Native fullscreen is requested on this
 * container (not the call panel), so the local audio/exit overlay lives in the
 * same top-layer subtree as the video while no application chrome is shown.
 * The shared track stays owned by voiceCall: nothing here stops or detaches it.
 */
export default function ShareViewer({ videoRef, label, audio }: Props) {
  const stageRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const fullscreenRef = useRef(false)
  const idleTimer = useRef<number | null>(null)
  const adjusting = useRef(false)
  const pointerOnAction = useRef(false)
  const pointerEntered = useRef(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [idle, setIdle] = useState(true)

  const clearIdleTimer = useCallback(() => {
    if (idleTimer.current !== null) {
      window.clearTimeout(idleTimer.current)
      idleTimer.current = null
    }
  }, [])

  const panelActive = useCallback(() => {
    const panel = panelRef.current
    if (!panel) return false
    if (adjusting.current || panel.matches(':hover')) return true
    const active = document.activeElement
    return Boolean(active && panel.contains(active))
  }, [])

  const hideWhenIdle = useCallback(() => {
    idleTimer.current = null
    if (!panelActive()) setIdle(true)
  }, [panelActive])

  const armIdleTimer = useCallback(() => {
    clearIdleTimer()
    idleTimer.current = window.setTimeout(hideWhenIdle, SHARE_FULLSCREEN_IDLE_MS)
  }, [clearIdleTimer, hideWhenIdle])

  const reveal = useCallback(() => {
    if (!fullscreenRef.current) return
    setIdle(false)
    armIdleTimer()
  }, [armIdleTimer])

  const exitFullscreen = useCallback(() => {
    if (document.fullscreenElement !== stageRef.current) return
    if (typeof document.exitFullscreen !== 'function') return
    void document.exitFullscreen().catch(() => undefined)
  }, [])

  useEffect(() => {
    const stage = stageRef.current
    const onFullscreenChange = () => {
      const active = Boolean(stage && document.fullscreenElement === stage)
      fullscreenRef.current = active
      adjusting.current = false
      setFullscreen(active)
      clearIdleTimer()
      if (active) {
        // A pointer click keeps focus on the button; do not let that retained
        // focus defeat idle hiding. Keyboard activation keeps its focus and
        // therefore keeps the focused panel revealed.
        const keyboardFocus = !pointerEntered.current
          && Boolean(document.activeElement && panelRef.current?.contains(document.activeElement))
        if (pointerEntered.current) {
          const focused = document.activeElement
          if (focused instanceof HTMLElement && stage?.contains(focused)) focused.blur()
        }
        pointerEntered.current = false
        setIdle(!keyboardFocus)
      } else {
        pointerEntered.current = false
        setIdle(true)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !fullscreenRef.current) return
      if (typeof document.exitFullscreen === 'function') void document.exitFullscreen().catch(() => undefined)
    }
    const onGlobalPointerUp = () => {
      if (!adjusting.current) return
      adjusting.current = false
      if (fullscreenRef.current) armIdleTimer()
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerup', onGlobalPointerUp)
    window.addEventListener('pointercancel', onGlobalPointerUp)
    onFullscreenChange()
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerup', onGlobalPointerUp)
      window.removeEventListener('pointercancel', onGlobalPointerUp)
      adjusting.current = false
      clearIdleTimer()
      // Track loss/unmount while fullscreen: leave fullscreen cleanly without
      // touching the track itself.
      if (stage && document.fullscreenElement === stage && typeof document.exitFullscreen === 'function') {
        void document.exitFullscreen().catch(() => undefined)
      }
    }
  }, [armIdleTimer, clearIdleTimer])

  const toggleFullscreen = () => {
    const stage = stageRef.current
    if (!stage) return
    if (document.fullscreenElement === stage) {
      exitFullscreen()
      return
    }
    pointerEntered.current = pointerOnAction.current
    pointerOnAction.current = false
    if (typeof stage.requestFullscreen !== 'function') return
    void stage.requestFullscreen().catch(() => undefined)
  }

  const wake = () => {
    if (!fullscreenRef.current) return
    reveal()
  }
  const onPanelEnter = () => {
    if (fullscreenRef.current && !idle) armIdleTimer()
  }
  const onPanelLeave = () => {
    if (fullscreenRef.current) armIdleTimer()
  }
  const onPanelFocus = () => {
    if (!fullscreenRef.current) return
    setIdle(false)
    armIdleTimer()
  }
  const onPanelBlur = () => {
    if (fullscreenRef.current) armIdleTimer()
  }
  const onPanelDown = () => {
    adjusting.current = true
    wake()
  }

  return (
    <div
      ref={stageRef}
      className={`voice-remote-stage${fullscreen ? ' is-fullscreen' : ''}`}
      aria-label="Демонстрация экрана"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-chrome-idle={fullscreen && idle ? 'true' : 'false'}
      onPointerMove={wake}
      onPointerDown={wake}
    >
      <video ref={videoRef} className="voice-remote-video" autoPlay playsInline muted />
      <span className="voice-remote-label">{label}</span>
      <div
        ref={panelRef}
        className="voice-remote-panel"
        data-has-audio={audio ? 'true' : 'false'}
        onPointerEnter={onPanelEnter}
        onPointerLeave={onPanelLeave}
        onFocus={onPanelFocus}
        onBlur={onPanelBlur}
        onPointerDown={onPanelDown}
        onInput={() => { if (fullscreenRef.current) armIdleTimer() }}
      >
        {audio}
        <div className="voice-remote-actions">
          <button
            type="button"
            className={`voice-remote-action${fullscreen ? ' is-exit' : ''}`}
            aria-label={fullscreen ? 'Выйти из полноэкранного режима' : 'Во весь экран'}
            title={fullscreen ? 'Выйти из полноэкранного режима' : 'Во весь экран'}
            onPointerDown={() => { pointerOnAction.current = true }}
            onClick={toggleFullscreen}
          >
            <Icon name={fullscreen ? 'close' : 'screen'} size={15} />
            <span>{fullscreen ? 'Выйти из полноэкранного режима' : 'Во весь экран'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
