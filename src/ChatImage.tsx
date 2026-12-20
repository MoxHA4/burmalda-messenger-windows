import { useEffect, useRef, useState } from 'react'
import { errorText } from './lib/api'
import { loadImage } from './lib/images'
import type { ImageDescriptor } from './lib/images'
import { Icon, Modal, Spinner } from './components'

export function ChatImage({ descriptor, chat, client }: { descriptor: ImageDescriptor; chat: string; client: string }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [open, setOpen] = useState(false)
  const objectUrl = useRef('')
  useEffect(() => {
    const controller = new AbortController()
    setUrl('')
    setError('')
    loadImage(descriptor, chat, client, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return
        objectUrl.current = URL.createObjectURL(blob)
        setUrl(objectUrl.current)
      })
      .catch(incoming => { if (!controller.signal.aborted) setError(errorText(incoming)) })
    return () => {
      controller.abort()
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current)
      objectUrl.current = ''
    }
  }, [descriptor, chat, client, attempt])

  if (url) {
    return (
      <>
        <button type="button" className="image-open" aria-label="Открыть картинку" onClick={() => setOpen(true)}>
          <img src={url} alt="Изображение в сообщении" width={descriptor.width} height={descriptor.height} />
        </button>
        {open && (
          <Modal title="Картинка" onClose={() => setOpen(false)} className="image-lightbox">
            <div className="lightbox-body">
              <img src={url} alt="Изображение в сообщении" width={descriptor.width} height={descriptor.height} />
            </div>
          </Modal>
        )}
      </>
    )
  }

  return (
    <span className="image-state" role="status">
      {error ? (
        <>
          <span className="image-state-text">{error}</span>
          <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>
            <Icon name="arrow-up" size={13} />Повторить
          </button>
        </>
      ) : (
        <><Spinner />Расшифровываем картинку…</>
      )}
    </span>
  )
}
