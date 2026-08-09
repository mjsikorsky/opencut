/**
 * Frame sequencing.
 *
 * With more than one page rendering, frames finish out of order — a page that
 * drew a solid colour returns long before one that had to seek a 4K video.
 * The encoder, however, can only be fed in order. This buffer reconciles the
 * two, and because pages are only handed as much work as they can hold, it
 * never grows beyond the concurrency level.
 */

export interface FrameSink {
  write(frame: Uint8Array): Promise<void>;
}

/** Reorders frames arriving out of sequence before writing them onward. */
export class FrameSequencer {
  private next: number;
  private readonly pending = new Map<number, Uint8Array>();
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly sink: FrameSink,
    firstIndex = 0,
  ) {
    this.next = firstIndex;
  }

  /** Frames received but not yet writable because an earlier one is missing. */
  get bufferedCount(): number {
    return this.pending.size;
  }

  /** Index of the next frame the encoder expects. */
  get nextIndex(): number {
    return this.next;
  }

  /**
   * Accept a frame. Resolves once this frame — and any it unblocked — have
   * been written, so the caller inherits the sink's backpressure.
   */
  async submit(index: number, frame: Uint8Array): Promise<void> {
    if (index < this.next) {
      throw new Error(`frame ${index} arrived after the encoder passed it`);
    }
    if (this.pending.has(index)) {
      throw new Error(`frame ${index} was submitted twice`);
    }
    this.pending.set(index, frame);

    // Serialise flushes: two concurrent submits must not interleave writes.
    this.flushing = this.flushing.then(() => this.flush());
    await this.flushing;
  }

  private async flush(): Promise<void> {
    for (;;) {
      const frame = this.pending.get(this.next);
      if (!frame) return;
      this.pending.delete(this.next);
      this.next += 1;
      await this.sink.write(frame);
    }
  }

  /** Throw if frames are still buffered, which would mean a lost frame. */
  assertDrained(): void {
    if (this.pending.size > 0) {
      const missing = this.next;
      throw new Error(
        `render finished with ${this.pending.size} frame(s) buffered; frame ${missing} never arrived`,
      );
    }
  }
}

/**
 * Hand out frame indices to workers.
 *
 * Pull-based rather than pre-sliced, so a page that hits a slow seek does not
 * hold up a contiguous block of the timeline while others idle.
 */
export class FrameQueue {
  private cursor: number;

  constructor(
    readonly firstIndex: number,
    readonly lastIndex: number,
  ) {
    this.cursor = firstIndex;
  }

  /** Next index, or null when the range is exhausted. */
  take(): number | null {
    if (this.cursor > this.lastIndex) return null;
    return this.cursor++;
  }

  get total(): number {
    return Math.max(0, this.lastIndex - this.firstIndex + 1);
  }
}

/**
 * Frame index range covering a render window.
 *
 * The end is exclusive in time but inclusive in frames: a 0–2s window at 30fps
 * renders frames 0 through 59, not 60, because frame 60 is the first frame of
 * the next second.
 */
export function frameRangeFor(
  startTime: number,
  endTime: number,
  fps: { num: number; den: number },
): { first: number; last: number } {
  const toFrame = (t: number) => (t * fps.num) / fps.den;
  const first = Math.max(0, Math.round(toFrame(startTime)));
  const exactLast = toFrame(endTime);
  // Guard against float noise turning 60.0 into 60.000000000000006, which
  // would add a spurious trailing frame.
  const rounded = Math.abs(exactLast - Math.round(exactLast)) < 1e-9
    ? Math.round(exactLast)
    : Math.ceil(exactLast);
  return { first, last: Math.max(first - 1, rounded - 1) };
}
