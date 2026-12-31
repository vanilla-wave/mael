// One job at a time. A job starts only when the one before has settled; while it waits or runs it can
// be aborted, except a lasting one. A job asked for under the name of one still waiting joins that one.

export type JobOptions = {
  /** A waiting job of the same name is joined instead of adding another. */
  name?: string;
  /** Never aborted: it runs to its end once added. */
  lasting?: boolean;
};

type Waiting = { abort: AbortController; name?: string; lasting: boolean; done: Promise<unknown> };

export class Jobs {
  /** `idle` is called whenever the last job has settled and none waits, however it ended. */
  constructor(private readonly idle: () => void = () => {}) {}

  private tail: Promise<unknown> = Promise.resolve();
  private running: Waiting | null = null;
  private readonly waiting = new Set<Waiting>();

  /** Whether a job runs or waits. */
  get busy(): boolean {
    return !!this.running || this.waiting.size > 0;
  }

  /**
   * Runs `work` after every job added before it has settled. Resolves with its result, or undefined
   * when it was aborted before its turn; rejects with its error. The signal aborts with abort().
   */
  add<T>(work: (signal: AbortSignal) => Promise<T>, options: JobOptions = {}): Promise<T | undefined> {
    for (const job of this.waiting) if (options.name !== undefined && job.name === options.name) return job.done as Promise<T | undefined>;
    const job: Waiting = { abort: new AbortController(), name: options.name, lasting: !!options.lasting, done: Promise.resolve() };
    const run = async () => {
      this.waiting.delete(job);
      if (job.abort.signal.aborted) {
        this.settled();
        return undefined;
      }
      this.running = job;
      try {
        return await work(job.abort.signal);
      } finally {
        if (this.running === job) this.running = null;
        this.settled();
      }
    };
    const done = this.tail.then(run, run);
    job.done = done;
    this.waiting.add(job);
    this.tail = done.catch(() => {});
    return done;
  }

  private settled() {
    if (!this.busy) this.idle();
  }

  /**
   * Aborts the running job and every waiting one, except lasting jobs. A job asked for later is a new
   * one. True when something was aborted.
   */
  abort(): boolean {
    // Those waiting now: a job that an abort listener adds is a new one, and runs.
    const waiting = [...this.waiting];
    let any = false;
    if (this.running && !this.running.lasting) {
      any = true;
      this.running.abort.abort();
    }
    for (const job of waiting) {
      if (job.lasting) continue;
      any = true;
      job.abort.abort();
      this.waiting.delete(job);
    }
    return any;
  }
}
