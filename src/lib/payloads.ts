// Read-only compatibility with message payloads authored by the web client.
// The desktop sends plain v1/v2/v4 payloads; older web messages may carry a
// signed v3 translation marker or a group translation marker. We display their
// text but never translate or re-send them.

export type GroupPayload = { kind: 'text' | 'translation'; text: string }

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function parseTranslation(payload: string): string {
  const parsed = object(JSON.parse(payload))
  if (!parsed || Object.keys(parsed).sort().join(',') !== 'text,type,v') throw new Error('Invalid translated message')
  if (parsed.type !== 'burmalda-translation' || parsed.v !== 1) throw new Error('Invalid translated message')
  if (typeof parsed.text !== 'string' || !parsed.text.trim() || [...parsed.text].length > 3000) throw new Error('Invalid translated message')
  return parsed.text
}

export function parseGroupPayload(payload: string): GroupPayload {
  // Every plain message is either arbitrary text or a JSON image descriptor,
  // never this exact marker. Unknown JSON stays text.
  if (!payload.startsWith('{')) return { kind: 'text', text: payload }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return { kind: 'text', text: payload }
  }
  const data = object(parsed)
  if (!data || Object.keys(data).sort().join(',') !== 'burmalda,text,v') return { kind: 'text', text: payload }
  if (data.burmalda !== 'translation' || data.v !== 1) return { kind: 'text', text: payload }
  if (typeof data.text !== 'string' || !data.text.trim() || [...data.text].length > 3000) return { kind: 'text', text: payload }
  return { kind: 'translation', text: data.text }
}
