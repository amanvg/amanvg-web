import type { Bounds, Frame } from './api.ts'

export interface Preview {
  image: ImageBitmap
  bounds: Bounds
}

type LoadPreview = (frame: Frame, signal: AbortSignal) => Promise<Preview>

// Start with the endpoints and then bisect gaps. A partially loaded loop
// should cover the whole timeline, not just the last few minutes.
function spread(frames: Frame[]): Frame[] {
  if (frames.length < 2) return frames.slice()
  const last = frames.length - 1
  const order = [frames[last], frames[0]]
  const gaps = [[0, last]]
  for (const [left, right] of gaps) {
    if (right - left < 2) continue
    const mid = Math.floor((left + right) / 2)
    order.push(frames[mid])
    gaps.push([left, mid], [mid, right])
  }
  return order
}

// One decoded preview per scan, owned by the current window. The URL
// includes station, product and scan time; a refresh can reuse overlapping
// scans even when their slider indices have changed.
export class FrameBuffer {
  private readonly load: LoadPreview
  private readonly changed: () => void
  private readonly decoded = new Map<string, Preview>()
  private readonly active = new Map<string, AbortController>()
  private readonly failed = new Set<string>()
  private frames: Frame[] = []
  private queue: Frame[] = []
  private target = 0

  constructor(load: LoadPreview, changed: () => void) {
    this.load = load
    this.changed = changed
  }

  get ready() { return this.decoded.size }

  setWindow(frames: Frame[], target: number) {
    const keep = new Set(frames.map(f => f.url))
    const expired: Preview[] = []
    for (const [url, preview] of this.decoded) {
      if (keep.has(url)) continue
      expired.push(preview)
      this.decoded.delete(url)
    }
    for (const [url, controller] of this.active) {
      if (keep.has(url)) continue
      controller.abort()
      this.active.delete(url)
    }
    this.failed.clear()
    this.frames = frames
    this.queue = spread(frames).filter(f => !this.decoded.has(f.url) && !this.active.has(f.url))
    this.select(target)
    // Let the renderer replace or detach the old image before it is closed.
    if (expired.length) this.changed()
    for (const preview of expired) preview.image.close()
  }

  hasFailed(index: number) { return this.failed.has(this.frames[index]?.url) }
  get failures() { return this.failed.size }

  nextForPlayback(index: number): number | null {
    // Only manual selection should retry a failed scan.
    for (let step = 1; step <= this.frames.length; step++) {
      const next = (index + step) % this.frames.length
      if (!this.hasFailed(next)) return next
    }
    return null
  }

  select(index: number) {
    this.target = index
    const frame = this.frames[index]
    if (frame && this.failed.delete(frame.url)) this.queue.unshift(frame)
    this.pump()
  }

  nearest(index: number): { index: number; preview: Preview } | null {
    for (let offset = 0; offset < this.frames.length; offset++) {
      for (const i of [index - offset, index + offset]) {
        const frame = this.frames[i]
        const preview = frame && this.decoded.get(frame.url)
        if (preview) return { index: i, preview }
      }
    }
    return null
  }

  private pump() {
    // Five background slots plus a spare for the newest seek. Don't
    // abort and restart every request when the thumb changes direction.
    const wanted = this.frames[this.target]
    if (this.active.size < 6 && wanted) {
      const at = this.queue.indexOf(wanted)
      if (at !== -1) this.start(this.queue.splice(at, 1)[0])
    }
    while (this.active.size < 5 && this.queue.length) this.start(this.queue.shift()!)
  }

  private async start(frame: Frame) {
    const controller = new AbortController()
    this.active.set(frame.url, controller)
    try {
      const preview = await this.load(frame, controller.signal)
      if (controller.signal.aborted) preview.image.close()
      else this.decoded.set(frame.url, preview)
    } catch {
      if (!controller.signal.aborted) this.failed.add(frame.url)
    } finally {
      // A→B→A can start a new request for this URL before an old decode
      // finishes. Only its owner can publish a result or free the slot.
      if (this.active.get(frame.url) === controller) {
        this.active.delete(frame.url)
        this.pump()
        this.changed()
      }
    }
  }
}
