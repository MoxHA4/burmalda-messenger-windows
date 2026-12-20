import test from 'node:test'
import assert from 'node:assert/strict'
import {
  runWindowsScenario,
  runDirectScenario,
  runAllModeClipCheck,
} from './audio-clock-harness.mjs'

const SECONDS = 5

function assertClean(label, result) {
  const { metrics, workletStats } = result
  assert.equal(workletStats.resets, 0, `${label}: worklet queue resets`)
  assert.equal(metrics.missingExpectedFrames, 0, `${label}: missing source frames ${metrics.missingExpectedMarkers}`)
  assert.equal(metrics.missingDeliveredFrames, 0, `${label}: missing delivered frames ${metrics.missingDeliveredMarkers}`)
  assert.equal(metrics.shortDeliveredFrames, 0, `${label}: short rendered frames`)
  assert.equal(metrics.gaps, 0, `${label}: steady gaps ${metrics.gapSamples}`)
  assert.equal(metrics.underflowFrames, 0, `${label}: underflow frames`)
  assert.equal(metrics.clippedSamples, 0, `${label}: clipped samples`)
  if ('adapterMissingFrames' in result) {
    assert.equal(result.adapterMissingFrames, 0, `${label}: adapter dropped frames`)
  }
  assert.ok(metrics.startupSilenceFrames <= 4800, `${label}: startup cushion bounded (${metrics.startupSilenceFrames})`)
}

test('Windows owner capture: ideal resume clock keeps every 20 ms frame and renders without gaps', async () => {
  const result = await runWindowsScenario({ seconds: SECONDS, tick: {}, helper: {}, ipc: { delayMs: 1, jitterMs: 0 } })
  assertClean('ideal', result)
  assert.equal(result.expectedChunkMarkers, 250)
})

test('Windows owner capture: timer/IPC/helper jitter is absorbed by bounded buffering', async () => {
  const result = await runWindowsScenario({
    seconds: SECONDS,
    tick: { jitterMs: 1.5, seed: 11 },
    helper: { jitterMs: 1, seed: 101 },
    ipc: { delayMs: 1, jitterMs: 1.5, seed: 202 },
  })
  assertClean('jitter', result)
})

test('Windows owner capture: 20.5 ms timer drift catches up to wall clock instead of lowering sample rate', async () => {
  const result = await runWindowsScenario({
    seconds: SECONDS,
    tick: { periodExtraMs: 0.5, seed: 11 },
    helper: {},
    ipc: { delayMs: 1, jitterMs: 0 },
  })
  assertClean('slow-timer', result)
})

test('Windows owner capture: 60 ms timer stalls resync in bounded latency without forcing steady gaps', async () => {
  const result = await runWindowsScenario({
    seconds: SECONDS,
    tick: { jitterMs: 1, stallEvery: 40, stallMs: 60, seed: 11 },
    helper: { jitterMs: 0.5, seed: 101 },
    ipc: { delayMs: 1, jitterMs: 1, seed: 202 },
  })
  assertClean('stall', result)
})

test('Worklet does not purge its queue after ~2 s of continuous production stream', async () => {
  const result = await runDirectScenario({
    seconds: SECONDS,
    helper: { jitterMs: 1, seed: 101 },
    ipc: { delayMs: 1, jitterMs: 1.5, seed: 202 },
  })
  assertClean('direct', result)
  assert.ok(result.workletStats.maxQueueFrames <= 24_000, 'worklet queue stays bounded')
})

test('Single-source 48 kHz stereo playback does not clip; measured two-source full-scale sum still reports clipping', async () => {
  const single = await runWindowsScenario({ seconds: 1, tick: {}, helper: {}, ipc: { delayMs: 1, jitterMs: 0 }, amplitude: 8192 })
  assert.equal(single.metrics.clippedSamples, 0)
  const two = await runAllModeClipCheck({ amplitudeA: 26200, amplitudeB: 26200, seconds: 1 })
  assert.ok(Number.isFinite(two.clippedSamples))
  assert.ok(two.maxAbs <= 32768)
})
