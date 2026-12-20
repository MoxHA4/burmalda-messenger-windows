import { useEffect, useRef, useState } from 'react'
import type { VoiceCallController } from './lib/voiceCall'
import { Icon } from './components'
import './styles/share-picker.css'

export default function SharePanel({ calls }: { calls: VoiceCallController }) {
  const call = calls.call
  if (!call || call.self_state !== 'joined') return null
  const ready = calls.e2ee === 'ready' && call.state === 'active'

  return <>
    <div className="share-row" data-sharing={calls.sharing} data-audio={calls.shareAudioActive}>
      {calls.sharing
        ? <button type="button" className="share-action is-live" aria-label="Остановить демонстрацию экрана"
            onClick={() => void calls.stopShare('Демонстрация экрана остановлена. Звонок продолжается.')}>
            <Icon name="screen" size={15} /><span>Остановить демонстрацию</span>
          </button>
        : <button type="button" className="share-action" aria-label="Начать демонстрацию экрана" disabled={!ready || calls.shareBusy}
            title={ready ? 'Начать демонстрацию экрана' : 'Дождитесь готовности шифрования'}
            onClick={() => void calls.openSharePicker()}>
            <Icon name="screen" size={15} /><span>{calls.shareBusy ? 'Готовим демонстрацию…' : 'Начать демонстрацию экрана'}</span>
          </button>}
      {calls.sharing && <span className="share-state" role="status" data-share-state="live">
        {calls.shareAudioActive ? 'Со звуком' : 'Без звука'}
      </span>}
    </div>
    {calls.shareError && <p className="share-error" role="alert">{calls.shareError}
      <button type="button" className="share-dismiss" aria-label="Скрыть ошибку демонстрации" onClick={calls.dismissShareError}>×</button>
    </p>}
    {calls.shareNotice && <p className="share-notice" role="status">{calls.shareNotice}
      <button type="button" className="share-dismiss" aria-label="Скрыть сообщение демонстрации" onClick={calls.dismissShareNotice}>×</button>
    </p>}
    {calls.sharing && !calls.shareAudioActive && calls.shareAudioNote && <p className="share-note" role="status">{calls.shareAudioNote}</p>}

    {calls.sharePickerOpen && <SharePicker calls={calls} />}
  </>
}

function Filter({ label, value, change }: { label: string; value: string; change: (text: string) => void }) {
  return <label className="share-filter">
    <Icon name="search" size={16} />
    <input type="search" aria-label={label} placeholder={label} value={value}
      onChange={event => change(event.currentTarget.value)} />
  </label>
}

function FirefoxAudio({ calls }: { calls: VoiceCallController }) {
  const phase = calls.shareFirefoxPhase
  const bound = phase === 'bound'
  const waiting = phase === 'awaiting-pause' || phase === 'awaiting-resume'
  const error = phase === 'expired' || phase === 'failed'
  const hint = {
    idle: 'Сначала включите ролик.',
    cancelled: 'Поиск отменён. Можно начать заново.',
    'awaiting-pause': 'Поставьте ролик на паузу на пару секунд, затем включите снова.',
    'awaiting-resume': 'Теперь включите ролик снова.',
    failed: 'Не удалось определить источник. Поставьте на паузу только нужный ролик.',
    expired: 'Время вышло. Найдите ролик заново.',
    bound: `Ролик найден. Начните показ через ${calls.shareFirefoxSeconds} с.`,
  }[phase]
  return <div className="share-firefox" data-phase={phase}>
    <div><strong>Только ролик в Firefox</strong><p role="status">{hint}</p></div>
    {bound || waiting
      ? <button type="button" onClick={calls.resetFirefoxBinding}>{bound ? 'Убрать' : 'Отменить'}</button>
      : <button type="button" onClick={() => void calls.bindFirefoxAudio()}>{error ? 'Повторить' : 'Найти ролик'}</button>}
  </div>
}

function AudioList({ calls }: { calls: VoiceCallController }) {
  const [query, setQuery] = useState('')
  const apps = calls.shareApps
  if (calls.shareAudioMode === 'all') return <>
    <p className="share-caption">Зрители услышат даже звонки и уведомления. Новые приложения подключатся автоматически.</p>
    <ul className="share-audio-snapshot" aria-label="Доступны при открытии списка">
      {apps.map(app => <li key={app.token} title={app.label}><Icon name="check" size={15} /><span>{app.label}</span></li>)}
    </ul>
  </>
  if (!apps.length) return <p className="share-empty">Включите звук в нужном приложении и снова откройте список.</p>
  const matches = apps.filter(app => app.label.toLowerCase().includes(query.trim().toLowerCase()))
  return <>
    {apps.length > 4 && <Filter label="Поиск приложений" value={query} change={setQuery} />}
    <div className="share-apps" role="radiogroup" aria-label="Приложение со звуком">
      {matches.map(app => <label key={app.token} title={app.label}>
        <input type="radio" name="share-app" value={app.token} checked={calls.shareAudioChoice === app.token}
          onChange={() => calls.setShareAudioChoice(app.token)} />
        <span>{app.label}</span>
      </label>)}
      {!matches.length && <p className="share-empty">Нет совпадений</p>}
    </div>
  </>
}

function SharePicker({ calls }: { calls: VoiceCallController }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [token, setToken] = useState(() => calls.shareSources[0]?.token)
  const selected = calls.shareSources.find(source => source.token === token)
  const sources = calls.shareSources.filter(source => source.name.toLowerCase().includes(query.trim().toLowerCase()))
  const sourceBound = calls.shareSourceBound === true
  const all = !sourceBound && calls.shareAudioMode === 'all'
  const audio = calls.shareAudioOptIn && calls.shareAudioAvailable
  const phase = all || sourceBound ? 'idle' : calls.shareFirefoxPhase
  const bound = !sourceBound && audio && phase === 'bound' && calls.shareFirefoxSeconds > 0
  const waiting = phase === 'awaiting-pause' || phase === 'awaiting-resume'
  const selectedApp = calls.shareApps.find(app => app.token === calls.shareAudioChoice)
  const missingChoice = !sourceBound && !all && !bound && calls.shareApps.length > 0 && !selectedApp
  const needsRetry = !sourceBound && (phase === 'failed' || phase === 'expired' || (phase === 'bound' && !bound))
  const blocked = !sourceBound && audio && (waiting || needsRetry || missingChoice)
  const sourceSummary = selected?.kind === 'screen'
    ? 'Звук всех приложений, кроме Бурмалды'
    : 'Только звук выбранного приложения'
  const silent = !audio || (!sourceBound && !all && !bound && calls.shareApps.length === 0)
  const summary = !audio ? 'Без звука демонстрации'
    : sourceBound ? sourceSummary
    : waiting ? 'Ждём действия в Firefox'
    : needsRetry ? 'Повторите поиск или выключите звук'
    : missingChoice ? (calls.shareBindingAvailable ? 'Выберите приложение или ролик' : 'Выберите приложение')
    : silent ? 'Без звука демонстрации'
    : all ? (calls.shareApps.length ? 'Звук приложений' : 'Ждём звук приложений')
    : bound ? 'Ролик в Firefox' : selectedApp?.label

  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])

  const cancel = () => void calls.cancelSharePicker()
  return <dialog ref={dialog} className="share-picker" aria-label="Выбор источника демонстрации" aria-modal="true"
    onCancel={event => { event.preventDefault(); cancel() }}>
    <header className="share-picker-head">
      <h2>Демонстрация экрана</h2>
      <button type="button" className="share-close" aria-label="Закрыть выбор источника" onClick={cancel}>
        <Icon name="close" size={18} />
      </button>
    </header>
    <div className="share-columns">
      <section className="share-video-pane">
        <div className="share-pane-head">
          <h3>Что показать</h3>
          {calls.shareSources.length > 4 && <Filter label="Поиск окон" value={query} change={setQuery} />}
        </div>
        <div className="share-sources" role="radiogroup" aria-label="Источники экрана" data-single={calls.shareSources.length === 1}>
          {sources.map(source => <label key={source.token} className="share-source" title={source.name}>
            <input type="radio" role="radio" name="video-source" aria-label={source.name} checked={source.token === token}
              onChange={() => {
                if (waiting || phase === 'bound') calls.resetFirefoxBinding()
                setToken(source.token)
              }} />
            {source.thumbnail ? <img src={source.thumbnail} alt="" />
              : <span className="share-source-fallback"><Icon name="screen" size={24} /></span>}
            <span className="share-source-name">{source.name}</span>
            <span className="share-kind">{source.kind === 'screen' ? 'Экран' : 'Окно'}</span>
            {source.token === token && <span className="share-tick"><Icon name="check" size={15} /></span>}
          </label>)}
          {!sources.length && <p className="share-empty">Ничего не найдено. Измените запрос.</p>}
        </div>
      </section>
      <section className="share-audio-pane">
        <div className="share-pane-head">
          <label className="share-switch">Звук демонстрации
            <input type="checkbox" aria-label="Передавать звук приложения" checked={calls.shareAudioOptIn}
              onChange={event => calls.setShareAudioEnabled(event.target.checked)} />
          </label>
        </div>
        {audio ? (sourceBound
          ? <p className="share-caption">{sourceSummary}</p>
          : <>
            <div className="share-audio-modes" role="radiogroup" aria-label="Режим звука приложений">
              {(['single','all'] as const).map(mode => {
                const name = mode === 'all' ? 'Весь компьютер' : 'Одно приложение'
                return <label key={mode}>
                  <input type="radio" name="share-audio-mode" aria-label={name} checked={mode === calls.shareAudioMode}
                    onChange={() => calls.setShareAudioMode(mode)} />{name}
                </label>
              })}
            </div>
            {!all && !bound && !waiting && <p className="share-caption">В эфир попадут все вкладки, звонки и уведомления приложения.</p>}
            <AudioList key={calls.shareAudioMode} calls={calls} />
            {!all && calls.shareBindingAvailable && <FirefoxAudio calls={calls} />}
          </>
        ) : <div className="share-silent">
          <Icon name="volume-off" size={30} />
          <strong>{calls.shareAudioOptIn ? (calls.shareAudioNote ? 'Звук недоступен' : 'Ищем источники…') : 'Только видео'}</strong>
          <p>{calls.shareAudioOptIn ? calls.shareAudioNote : 'Микрофон работает отдельно.'}</p>
        </div>}
      </section>
    </div>
    <footer className="share-picker-actions">
      <div className="share-summary">
        <span title={selected?.name}><Icon name="screen" size={16} />{selected?.name || 'Выберите окно'}</span>
        <span title={summary}><Icon name={silent ? 'volume-off' : 'volume'} size={16} />{summary}</span>
      </div>
      <button type="button" className="share-cancel" onClick={cancel}>Отмена</button>
      <button type="button" className="share-start" aria-label="Начать демонстрацию" disabled={!selected || calls.shareBusy || blocked}
        onClick={() => selected && void calls.confirmShare(selected.token)}>Начать демонстрацию</button>
    </footer>
  </dialog>
}
