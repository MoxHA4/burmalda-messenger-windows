import { useEffect, useRef, useState } from 'react'
import { volumeFor, toPercent } from './lib/callVolume'
import { SHARE_DEFAULT, SHARE_FPS, SHARE_QUALITIES, type ShareFps, type ShareQuality } from './lib/screenshareProfile'
import './styles/call-settings.css'
import type { VoiceCallController } from './lib/voiceCall'
import { Icon } from './components'
import SharePanel from './SharePanel'
import ShareViewer from './ShareViewer'

function RemoteShareAudio({ calls }: { calls: VoiceCallController }) {
  return <div className="voice-share-audio" role="group" aria-label="Звук демонстрации">
    <span className="voice-share-audio-label">Громкость звука демонстрации</span>
    <input type="range" min={0} max={100} step={5} value={Math.round(calls.remoteShareLevel * 100)}
      aria-label="Громкость звука демонстрации"
      onChange={event => calls.setRemoteShareLevel(Number(event.target.value) / 100)} />
    <span className="voice-share-audio-value">{Math.round(calls.remoteShareLevel * 100)}%</span>
    <button type="button" className="voice-share-audio-mute" aria-pressed={calls.remoteShareLevel === 0}
      aria-label={calls.remoteShareLevel === 0 ? 'Включить звук демонстрации' : 'Заглушить звук демонстрации локально'}
      title={calls.remoteShareLevel === 0 ? 'Включить звук демонстрации' : 'Заглушить только для вас'}
      onClick={calls.toggleRemoteShareMute}>
      <Icon name={calls.remoteShareLevel === 0 ? 'volume-off' : 'volume'} size={15} />
    </button>
  </div>
}

function statusText(calls: VoiceCallController) {
  if (calls.phase === 'connecting') return 'Подключаем звук…'
  if (calls.phase === 'error') return 'Ошибка звонка'
  if (calls.call?.state === 'ringing') return 'Вызываем…'
  if (calls.phase === 'connected') return 'На связи'
  return 'Звонок'
}

function CallSettings({ calls, close }: { calls: VoiceCallController; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [report, setReport] = useState('')
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    const el = dialog.current
    el?.showModal()
    return () => el?.close()
  }, [])
  const call = calls.call
  const peerSharing = calls.remoteShare || (call?.screen_share_owner && call.screen_share_owner !== calls.user?.id)
  const profile = calls.shareProfile ?? SHARE_DEFAULT
  return <dialog ref={dialog} className="call-settings" aria-label="Настройки звонка" onCancel={close}
    onClick={event => { if (event.target === dialog.current) close() }}>
    <div className="call-settings-body">
      <header><h2>Настройки звонка</h2><button type="button" className="text-button" onClick={close}>Закрыть</button></header>
      {call && <section><h3>Громкость у вас</h3>
        {call.participants.filter(p => !p.self).map(({user, state, identity}) => {
          const level = volumeFor(calls.levels || {}, user.id)
          const name = user.display_name || user.username
          const waiting = state !== 'joined'
          return <div key={user.id} className="call-person">
            <span title={'@' + user.username} className={calls.speaking.includes(identity) ? 'talking' : ''}>{name}</span>
            {waiting ? <small>Ждём ответа</small> : <>
              <input aria-label={`Громкость голоса: ${name}`} type="range" min={0} max={100} step={5}
                value={toPercent(level)} onChange={event => calls.setPersonLevel(user.id, Number(event.target.value) / 100)} />
              <output>{toPercent(level)}%</output>
              <button type="button" aria-pressed={!level} aria-label={`${level ? 'Заглушить' : 'Включить звук'}: ${name}`}
                onClick={() => calls.setPersonLevel(user.id, level ? 0 : 1)}><Icon name={level ? 'volume' : 'volume-off'} size={18}/></button>
            </>}
          </div>
        })}
      </section>}
      {call && (!peerSharing || calls.sharing) && <section><h3>Моя демонстрация</h3>
        <div className="call-quality">
          <label>Качество<select value={profile.quality} disabled={calls.applyingProfile || calls.shareBusy}
            onChange={event => void calls.changeProfile({ quality: event.target.value as ShareQuality })}>
            {SHARE_QUALITIES.map(q => <option value={q} key={q}>{q}</option>)}
          </select></label>
          <label>Кадров в секунду<select value={profile.fps} disabled={calls.applyingProfile || calls.shareBusy}
            onChange={event => void calls.changeProfile({ fps: Number(event.target.value) as ShareFps })}>
            {SHARE_FPS.map(n => <option value={n} key={n}>{n}</option>)}
          </select></label>
        </div>
        {calls.applyingProfile && <small role="status">Меняем качество…</small>}
        {calls.shareError && <p className="voice-error" role="alert">{calls.shareError}</p>}
      </section>}
      <button type="button" className="text-button" onClick={async () => setReport(await calls.getDiagnostics())}>Показать диагностику</button>
      {report && <textarea readOnly aria-label="Диагностика звонка" value={report} onFocus={e => e.currentTarget.select()} />}
      {call?.kind === 'group' && call.can_end && <div className="call-end-all">
        {confirm && <button className="text-button" type="button" onClick={() => setConfirm(false)}>Отмена</button>}
        <button type="button" className="text-button" onClick={() => {
          if (!confirm) return setConfirm(true)
          close(); void calls.end()
        }}>{confirm ? 'Да, завершить для всех' : 'Завершить звонок для всех'}</button>
      </div>}
    </div>
  </dialog>
}

export default function CallPanel({ calls }: { calls: VoiceCallController }) {
  const call = calls.call
  const [options, setOptions] = useState(false)
  useEffect(() => setOptions(false), [call?.id])
  const remoteShareName = call?.participants.find(item => item.identity === calls.remoteShare?.identity)?.user.display_name || 'Участник'
  return <>
    {options && <CallSettings calls={calls} close={() => setOptions(false)} />}
    <div className="call-audio" ref={calls.audioHost} aria-hidden="true" />

    {calls.busy && <section className="voice-call voice-call-toast" role="alertdialog" aria-label="Звонок уже идёт">
      <h3>Уже идёт другой звонок</h3>
      <p className="voice-copy">Сначала завершите текущий звонок.</p>
      <div className="voice-toast-actions">
        <button type="button" className="button button-outline" onClick={calls.dismissBusy}>Понятно</button>
      </div>
    </section>}

    {calls.error && !call && <section className="voice-call voice-call-toast" role="alert">
      <p className="voice-eyebrow">Звонок не начался</p>
      <p className="voice-error">{calls.error}</p>
      <button type="button" className="text-button" onClick={() => setOptions(true)}>Диагностика</button>
      <button type="button" className="text-button" onClick={calls.dismissError}>Скрыть</button>
    </section>}

    {call && call.self_state === 'invited' && <section className="voice-incoming" role="region" aria-label="Входящий звонок">
      <span className="voice-incoming-mark" aria-hidden="true"><Icon name="phone" size={19} /></span>
      <div className="voice-incoming-copy">
        <p className="voice-eyebrow">Входящий звонок</p>
        <h3>{call.title}</h3>
        <p>Микрофон включится после ответа.</p>
      </div>
      <div className="voice-incoming-actions">
        {call.can_accept && <button type="button" className="voice-accept" aria-label="Принять звонок" onClick={() => void calls.accept()}>
          <Icon name="phone" size={15} />Принять
        </button>}
        <button type="button" className="voice-decline" aria-label="Отклонить звонок" onClick={() => void calls.decline()}>
          Отклонить
        </button>
      </div>
    </section>}

    {call && call.self_state === 'joined' && <section className={`voice-call${calls.muted ? ' is-muted' : ''}`} role="region" aria-label="Звонок" data-phase={calls.phase} data-e2ee={calls.e2ee} data-muted={calls.muted}>
      <header className="voice-head">
        <div className="voice-heading">
          <h3>{call.title}</h3>
          <p className="voice-status" role="status">
            <span className={`voice-dot${calls.phase === 'connected' ? ' is-live' : ''}`} />
            {statusText(calls)}
            {calls.muted && <span className="muted-state"> · Микрофон выкл.</span>}
          </p>
        </div>
        <span className={`voice-e2ee is-${calls.e2ee}`} role="status" aria-live="polite" data-e2ee={calls.e2ee}>
          {calls.e2ee === 'ready'
            ? <span role="img" title="Звонок защищён сквозным шифрованием" aria-label="Сквозное шифрование звонка"><Icon name="lock" size={14} /></span>
            : calls.e2ee === 'error' ? 'Нет шифрования' : 'Готовим шифрование…'}
        </span>
      </header>

      {calls.remoteShare && <ShareViewer videoRef={calls.remoteVideoRef} label={`${remoteShareName} демонстрирует экран`}
        audio={calls.remoteShareAudio ? <RemoteShareAudio calls={calls} /> : undefined} />}

      <ul className="voice-people" aria-label="Участники звонка">
        {call.participants.slice(0, 3).map(item => {
          const speaking = calls.speaking.includes(item.identity) && !(item.self && calls.muted)
          const label = `${item.user.display_name}${item.self ? ' (вы)' : ''}${speaking ? ' · говорит' : ''}`
          return <li key={item.identity} className={speaking ? 'is-speaking' : ''} title={label} aria-label={label}>
            <span className="voice-avatar" aria-hidden="true">{(item.user.display_name || item.user.username || '?').trim().charAt(0).toLocaleUpperCase('ru')}</span>
            {speaking && <span className="voice-speaking-bars" aria-label="Говорит"><i /><i /><i /></span>}
          </li>
        })}
        {call.participants.length > 3 && <li>+{call.participants.length - 3}</li>}
      </ul>

      {calls.error && <p className="voice-error" role="alert">{calls.error}</p>}
      {calls.e2eeError && <p className="voice-error" role="alert">{calls.e2eeError}</p>}
      {calls.notice && <p className="voice-notice" role="status">{calls.notice}</p>}

      <div className="voice-controls" aria-label="Управление звонком">
        <button type="button" className="voice-control" aria-label="Настройки звонка" title="Громкость и качество демонстрации" onClick={() => setOptions(true)}>
          <Icon name="volume" size={17} />
        </button>
        <button type="button" className={`voice-control${calls.muted ? ' is-muted' : ''}`} aria-pressed={calls.muted}
          aria-label={calls.muted ? 'Включить микрофон' : 'Выключить микрофон'}
          title={calls.muted ? 'Включить микрофон' : 'Выключить микрофон'}
          onClick={() => void calls.toggleMute()}>
          <span className="voice-control-icon"><Icon name={calls.muted ? 'mic-off' : 'mic'} size={17} /></span>
        </button>
        {call.state === 'ringing' && call.can_cancel
          ? <button type="button" className="voice-control voice-control-end" title="Отменить звонок" aria-label="Отменить звонок" onClick={() => void calls.cancel()}>
              <span className="voice-control-icon"><Icon name="phone" size={17} /></span>
            </button>
          : call.kind === 'group' && call.can_leave
          ? <button type="button" className="voice-control voice-control-end" title="Выйти из звонка" aria-label="Выйти из звонка" onClick={() => void calls.leave()}>
              <span className="voice-control-icon"><Icon name="phone" size={17} /></span>
            </button>
          : <button type="button" className="voice-control voice-control-end" title="Завершить звонок" aria-label="Завершить звонок" onClick={() => void calls.end()}>
              <span className="voice-control-icon"><Icon name="phone" size={17} /></span>
            </button>}
      </div>

      {calls.remoteShareAudio && !calls.remoteShare && <RemoteShareAudio calls={calls} />}

      <SharePanel calls={calls} />

      {calls.needAudio && <button type="button" className="button button-outline voice-sound" onClick={() => void calls.enableSound()}>
        <Icon name="volume" size={14} />Включить звук
      </button>}
    </section>}
  </>
}
