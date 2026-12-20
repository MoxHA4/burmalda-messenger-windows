// Fixed-rate PCM tap for desktop screen-share audio.
// Receives interleaved float32 stereo blocks from the main-process capture adapter and
// writes them into a MediaStreamAudioDestinationNode. Starts after a bounded prefill
// cushion; if the queue underruns, output is silence rather than a stale repeated buffer.
// No network, storage or user data here.

class BurmaldaPcmTap extends AudioWorkletProcessor {
  constructor() {
    super()
    this.queue = []
    this.offset = 0
    this.queuedFrames = 0
    // Start with a small, bounded jitter cushion so main-process timer/IPC jitter does
    // not punch silence holes into the stream. Everything above the cap is dropped from
    // the oldest end to keep latency bounded; the frame counter is decremented as frames
    // are actually rendered (it measures queued, not lifetime, frames).
    this.prefillFrames = 4 * 960
    this.maxQueuedFrames = 24_000
    this.playing = false
    this.port.onmessage = event => {
      const data = event.data
      if (!(data instanceof Float32Array) || data.length < 2) return
      const frames = Math.floor(data.length / 2)
      if (frames > this.maxQueuedFrames) return
      if (this.queuedFrames + frames > this.maxQueuedFrames) {
        let overflow = this.queuedFrames + frames - this.maxQueuedFrames
        while (overflow > 0 && this.queue.length) {
          const block = this.queue[0]
          const available = Math.floor(block.length / 2) - this.offset
          if (overflow >= available) {
            this.queue.shift()
            this.offset = 0
            this.queuedFrames -= available
            overflow -= available
          } else {
            this.offset += overflow
            this.queuedFrames -= overflow
            overflow = 0
          }
        }
        if (overflow > 0) return
      }
      this.queue.push(data)
      this.queuedFrames += frames
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0]
    if (!output || output.length < 2) return true
    const left = output[0]
    const right = output[1]
    let written = 0
    if (!this.playing) {
      if (this.queuedFrames < this.prefillFrames) {
        for (let index = 0; index < left.length; index += 1) {
          left[index] = 0
          right[index] = 0
        }
        return true
      }
      this.playing = true
    }
    while (written < left.length && this.queue.length) {
      const block = this.queue[0]
      const availableFrames = Math.floor(block.length / 2) - this.offset
      const take = Math.min(left.length - written, availableFrames)
      for (let index = 0; index < take; index += 1) {
        const base = (this.offset + index) * 2
        left[written + index] = block[base]
        right[written + index] = block[base + 1]
      }
      written += take
      this.offset += take
      this.queuedFrames -= take
      if (this.offset >= Math.floor(block.length / 2)) {
        this.queue.shift()
        this.offset = 0
      }
    }
    for (let index = written; index < left.length; index += 1) {
      left[index] = 0
      right[index] = 0
    }
    return true
  }
}

registerProcessor('burmalda-share-pcm', BurmaldaPcmTap)
