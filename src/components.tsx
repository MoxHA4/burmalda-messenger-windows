import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'

const paths: Record<string, ReactNode> = {
  chat: <path d="M20 11.4a7.4 7.4 0 0 1-8 7.4 9.4 9.4 0 0 1-2.8-.4L4.5 20l1.4-4.1A7.4 7.4 0 1 1 20 11.4Z" />,
  search: <><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.5 15.5 4.2 4.2" /></>,
  settings: <><path d="M4 7h6m4 0h6M4 17h6m4 0h6" /><circle cx="12" cy="7" r="2.1" /><circle cx="16" cy="17" r="2.1" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  phone: <path d="M6.8 3.9h3.1l1.5 4-2 1.5a12.4 12.4 0 0 0 5.2 5.2l1.5-2 4 1.5v3.1a2.1 2.1 0 0 1-2.3 2.1A16.4 16.4 0 0 1 4.7 6.2a2.1 2.1 0 0 1 2.1-2.3Z" />,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.6 11a6.4 6.4 0 0 0 12.8 0M12 17.4V21M9 21h6" /></>,
  'mic-off': <><path d="M9 9v2a3 3 0 0 0 4.9 2.4M15 11V6a3 3 0 0 0-5.8-1M5.6 11a6.4 6.4 0 0 0 10.9 4.5M12 17.4V21M9 21h6M4 4l16 16" /></>,
  lock: <><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8.2 10V8a3.8 3.8 0 0 1 7.6 0v2" /></>,
  'arrow-left': <path d="M19 12H5m6-6-6 6 6 6" />,
  'arrow-right': <path d="M5 12h14m-6-6 6 6-6 6" />,
  'arrow-up': <path d="M12 19V5m-6 6 6-6 6 6" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m5 12.5 4.2 4.2L19 6.8" />,
  'check-double': <path d="m2.8 12.6 4 4L15.9 7.4M9.2 16.6l.9.9L20.1 7.4" />,
  clock: <><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></>,
  alert: <><circle cx="12" cy="12" r="8" /><path d="M12 8v5M12 16h.01" /></>,
  send: <><path d="m21 3-7.3 18-3.2-7.5L3 10.3 21 3Z" /><path d="M10.5 13.5 21 3" /></>,
  paperclip: <path d="m9.2 12.8 5.6-5.6a3.4 3.4 0 0 1 4.8 4.8l-7.2 7.2a5.1 5.1 0 0 1-7.2-7.2l7-7" />,
  file: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" /><path d="M14 3v5h5" /></>,
  image: <><rect x="3" y="3" width="18" height="18" rx="4" /><circle cx="8" cy="8" r="1.5" /><path d="m3 17 5-5 4 4 4-6 5 7" /></>,
  camera: <><path d="m8 5 2-2h4l2 2h4a2 2 0 0 1 2 2v12H2V7a2 2 0 0 1 2-2h4Z" /><circle cx="12" cy="12" r="4" /></>,
  logout: <><path d="M10 4H4v16h6M14 8l4 4-4 4M8 12h10" /></>,
  users: <><circle cx="9" cy="8.5" r="3.2" /><path d="M3.8 19.5a5.4 5.4 0 0 1 10.4 0M16.2 5.8a3 3 0 0 1 0 5.8M17.3 14.8a4.7 4.7 0 0 1 3 4.7" /></>,
  screen: <><rect x="3" y="4.5" width="18" height="12" rx="2" /><path d="M9 20h6M12 16.5V20" /></>,
  volume: <><path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z" /><path d="M15.2 9.2a4 4 0 0 1 0 5.6M17.7 6.8a7.4 7.4 0 0 1 0 10.4" /></>,
  'volume-off': <><path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z" /><path d="m15.5 9.5 4.5 4.5m0-4.5-4.5 4.5" /></>,
  star: <path d="m12 3.6 2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8L12 3.6Z" />,
}

export function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] ?? paths.chat}
    </svg>
  )
}

export function Mark({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const suffix = size === 'sm' ? ' mark-tile-sm' : size === 'lg' ? ' mark-tile-lg' : ''
  return (
    <span className={`mark-tile${suffix}`} aria-hidden="true">
      <svg className="icon" viewBox="0 0 28 28" fill="none">
        <path d="M10.6 7.8a7 7 0 0 0 0 12.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M17.4 7.8a7 7 0 0 1 0 12.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity=".52" />
        <circle cx="14" cy="14" r="1.7" fill="#cab7e8" />
      </svg>
    </span>
  )
}

const tones = ['sand', 'sage', 'slate', 'clay', 'bone', 'olive', 'plum']

function toneFor(value: string) {
  let hash = 0
  for (const character of value) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return tones[hash % tones.length]
}

const avatarPath = /^\/api\/(?:users|groups)\/[0-9a-f-]{36}\/avatar\?v=[0-9a-f-]{36}$/

export function Avatar({ name, id, src = null, small = false }: { name: string; id: string; src?: string | null; small?: boolean }) {
  const initial = Array.from(name.trim())[0]?.toLocaleUpperCase('ru') || '?'
  const safe = typeof src === 'string' && avatarPath.test(src)
  return (
    <span className={`avatar${small ? ' avatar-sm' : ''}`} data-tone={toneFor(id)} aria-hidden="true">
      {initial}
      {safe && <img src={src} alt="" onError={event => { event.currentTarget.style.display = 'none' }} />}
    </span>
  )
}

export function Modal({ title, onClose, children, className = '' }: { title: string; onClose: () => void; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const dialog = ref.current!
    dialog.showModal()
    return () => {
      dialog.close()
      previous?.focus()
    }
  }, [])
  return (
    <dialog
      ref={ref}
      className={`modal${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
    >
      <div className="modal-content">
        <header className="modal-heading">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть"><Icon name="close" /></button>
        </header>
        {children}
      </div>
    </dialog>
  )
}

export function Notice({ children }: { children: ReactNode }) {
  return <p className="error-notice" role="alert">{children}</p>
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />
}
