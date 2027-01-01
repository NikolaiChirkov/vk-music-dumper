const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export class RateLimiter {
  private readonly minIntervalMs: number
  private nextSlot = 0
  private chain: Promise<void> = Promise.resolve()

  constructor(minIntervalMs: number) {
    this.minIntervalMs = Math.max(0, minIntervalMs)
  }

  wait(): Promise<void> {
    const run = this.chain.then(async () => {
      const now = Date.now()
      const at = Math.max(now, this.nextSlot)
      this.nextSlot = at + this.minIntervalMs
      if (at > now) await sleep(at - now)
    })
    this.chain = run.catch(() => {})
    return run
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.wait()
    return fn()
  }
}
