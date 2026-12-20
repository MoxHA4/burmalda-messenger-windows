import { useState } from 'react'
import { loadFile, saveBlob, formatFileSize } from './lib/files'
import type { FileDescriptor } from './lib/files'
import { Icon } from './components'

// Files are never fetched until the user clicks «Скачать». The decrypted Blob is
// typed as application/octet-stream and saved through a local <a download>.
export function ChatFile({ descriptor, chat, client }: { descriptor: FileDescriptor; chat: string; client: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function download() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      saveBlob(await loadFile(descriptor, chat, client), descriptor.name)
    } catch {
      setError('Не удалось скачать файл')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="chat-file">
      <span className="chat-file-icon" aria-hidden="true"><Icon name="file" size={17} /></span>
      <span className="chat-file-info">
        <strong title={descriptor.name}>{descriptor.name}</strong>
        <small>{formatFileSize(descriptor.size)}</small>
      </span>
      <button type="button" className="text-button chat-file-download" disabled={busy} onClick={() => void download()}>Скачать</button>
      {error && <span className="chat-file-error" role="alert">{error}</span>}
    </div>
  )
}
