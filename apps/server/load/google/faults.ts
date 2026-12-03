// Configurable provider latency and failures for the load test preload (load/google-doubles.mjs). Plain Node loads this
// file with type stripping, so it uses erasable TypeScript only and has no runtime imports.

export type LatencySpec =
  | { kind: 'fixed'; ms: number }
  | { kind: 'uniform'; min: number; max: number }
  | { kind: 'normal'; mean: number; sd: number };

export interface FaultConfig {
  latency: LatencySpec;
  /** Share of requests (0–1) answered with `errorStatus`. */
  errorRate: number;
  errorStatus: number;
  /** Share of requests (0–1) that never answer: they end when the caller's abort signal (the adapters' 10 s timeout) fires. */
  timeoutRate: number;
  /** A request that never answers and has no abort signal fails as a network error after this long. */
  hangMs: number;
  /** Seed of the random sequence behind latency samples and failures, so a run can be repeated. */
  seed: number;
}

export const NO_FAULTS: FaultConfig = Object.freeze({
  latency: Object.freeze({ kind: 'fixed', ms: 0 }), errorRate: 0, errorStatus: 503, timeoutRate: 0, hangMs: 60_000, seed: 1,
});

/** The environment variables read by parseFaultConfig, with their accepted forms. */
export const FAULT_ENV = {
  FAKE_GOOGLE_LATENCY: '<ms> | fixed:<ms> | uniform:<min>-<max> | normal:<mean>,<sd> (milliseconds)',
  FAKE_GOOGLE_ERROR_RATE: '0–1',
  FAKE_GOOGLE_ERROR_STATUS: '400–599',
  FAKE_GOOGLE_TIMEOUT_RATE: '0–1 (ERROR_RATE + TIMEOUT_RATE ≤ 1)',
  FAKE_GOOGLE_HANG_MS: 'milliseconds > 0',
  FAKE_GOOGLE_SEED: 'integer',
} as const;
type FaultEnv = Partial<Record<keyof typeof FAULT_ENV, string>>;

export class FaultConfigError extends Error {}

const fail = (name: keyof typeof FAULT_ENV, value: string): never => {
  throw new FaultConfigError(`${name}=${JSON.stringify(value)} is invalid; expected ${FAULT_ENV[name]}`);
};
const NUMBER = String.raw`\d+(?:\.\d+)?`;

function latency(value: string): LatencySpec {
  const text = value.trim();
  const fixed = new RegExp(`^(?:fixed:)?(${NUMBER})$`).exec(text);
  if (fixed) return { kind: 'fixed', ms: Number(fixed[1]) };
  const uniform = new RegExp(`^uniform:(${NUMBER})-(${NUMBER})$`).exec(text);
  if (uniform && Number(uniform[1]) <= Number(uniform[2])) return { kind: 'uniform', min: Number(uniform[1]), max: Number(uniform[2]) };
  const normal = new RegExp(`^normal:(${NUMBER}),(${NUMBER})$`).exec(text);
  if (normal) return { kind: 'normal', mean: Number(normal[1]), sd: Number(normal[2]) };
  return fail('FAKE_GOOGLE_LATENCY', value);
}

function number(env: FaultEnv, name: keyof typeof FAULT_ENV, fallback: number, valid: (value: number) => boolean): number {
  const text = env[name]?.trim();
  if (text === undefined || text === '') return fallback;
  const value = Number(text);
  return Number.isFinite(value) && valid(value) ? value : fail(name, text);
}

/** Unset or empty variables keep NO_FAULTS; anything malformed throws so a load run never starts with a silent default. */
export function parseFaultConfig(env: FaultEnv): FaultConfig {
  const rate = (value: number) => value >= 0 && value <= 1;
  const latencyText = env.FAKE_GOOGLE_LATENCY?.trim();
  const config: FaultConfig = {
    latency: latencyText ? latency(latencyText) : NO_FAULTS.latency,
    errorRate: number(env, 'FAKE_GOOGLE_ERROR_RATE', NO_FAULTS.errorRate, rate),
    errorStatus: number(env, 'FAKE_GOOGLE_ERROR_STATUS', NO_FAULTS.errorStatus, value => Number.isInteger(value) && value >= 400 && value <= 599),
    timeoutRate: number(env, 'FAKE_GOOGLE_TIMEOUT_RATE', NO_FAULTS.timeoutRate, rate),
    hangMs: number(env, 'FAKE_GOOGLE_HANG_MS', NO_FAULTS.hangMs, value => value > 0),
    seed: number(env, 'FAKE_GOOGLE_SEED', NO_FAULTS.seed, Number.isSafeInteger),
  };
  if (config.errorRate + config.timeoutRate > 1) fail('FAKE_GOOGLE_TIMEOUT_RATE', String(env.FAKE_GOOGLE_TIMEOUT_RATE));
  return config;
}

/** mulberry32: a small deterministic PRNG returning [0, 1). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function sampleLatency(spec: LatencySpec, random: () => number): number {
  switch (spec.kind) {
    case 'fixed': return spec.ms;
    case 'uniform': return spec.min + (spec.max - spec.min) * random();
    case 'normal': {
      // Box–Muller; negative samples are clamped to an immediate answer.
      const gaussian = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
      return Math.max(0, spec.mean + spec.sd * gaussian);
    }
  }
}

const aborted = (signal: AbortSignal) => signal.reason ?? new DOMException('This operation was aborted', 'AbortError');

/** Resolves after `ms`, or rejects with the signal's reason (as fetch does) once it aborts. */
export function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(aborted(signal)); return; }
    const onAbort = () => { clearTimeout(timer); reject(aborted(signal!)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Wraps each simulated answer in the configured delay and failure draw. Holds the random sequence, so share one per process. */
export class FaultInjector {
  readonly config: FaultConfig;
  readonly #random: () => number;
  readonly #sleep: Sleep;

  constructor(config: FaultConfig, random: () => number = seededRandom(config.seed), sleep: Sleep = waitFor) {
    this.config = config;
    this.#random = random;
    this.#sleep = sleep;
  }

  async run(signal: AbortSignal | undefined, answer: () => Response | Promise<Response>): Promise<Response> {
    const delay = sampleLatency(this.config.latency, this.#random);
    if (delay > 0 || signal?.aborted) await this.#sleep(delay, signal);
    const draw = this.#random();
    if (draw < this.config.errorRate) {
      return new Response(JSON.stringify({ error: { code: this.config.errorStatus, status: 'UNAVAILABLE', message: 'fake Google failure' } }),
        { status: this.config.errorStatus, headers: { 'content-type': 'application/json' } });
    }
    if (draw < this.config.errorRate + this.config.timeoutRate) {
      await this.#sleep(this.config.hangMs, signal);
      throw new TypeError('fetch failed', { cause: new Error('fake Google request hung without an abort signal') });
    }
    return answer();
  }
}
