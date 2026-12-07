export interface TaskletsConfig {
  maxWorkers?: number | 'auto';          // Number of worker threads (or 'auto' for CPU count)
  workers?: number;                      // Alias for maxWorkers (deprecated, use maxWorkers)
  minWorkers?: number;                   // Workers kept warm (spawned on creation when prewarm is on); 0 = fully lazy
  prewarm?: boolean;                     // Spawn minWorkers eagerly and replenish them (default true; false for the singleton)
  idleTimeout?: number;          // Time in ms before killing idle workers
  timeout?: number;              // Global task timeout in ms (execution time; 0 = none). Overridable per task
  logging?: 'debug' | 'info' | 'warn' | 'error' | 'none';
  workload?: 'cpu' | 'io' | 'mixed';    // Optimizes scheduler for workload type
  adaptive?: boolean;                    // Enable adaptive mode for auto-scaling
  maxMemory?: number;                    // Max memory usage in % (0-100). Safety limit (1 worker) at 5% free RAM.
  allowedModules?: string[];             // Optional allowlist for paths allowed in MODULE: prefix
  priorityAging?: number;                // Serve a lower priority after it was passed over this many times (default 10; 0 = strict)
}

export type TaskPriority = 'high' | 'normal' | 'low';

export type TaskFunction<T = any> = ((...args: any[]) => T | Promise<T>) | string;

/** Values accepted in `transfer`: an ArrayBuffer, or a view (TypedArray, DataView, Buffer) that spans its whole buffer. */
export type TransferableValue = ArrayBuffer | ArrayBufferView;

/**
 * Signature of the `transfer(value, list)` helper available inside function tasks
 * (and from '@wendelmax/tasklets/transfer' in MODULE: tasks) to return buffers without copying.
 */
export type TransferResultFunction = <V>(value: V, list: TransferableValue[]) => V;

export interface TaskOptions<T = any> {
  task: TaskFunction<T>;
  args?: any[];
  /**
   * Buffers to move to the worker instead of copying them. They are detached in the
   * caller when the task is dispatched: treat them as gone once run() is called.
   * Not supported by retry().
   */
  transfer?: TransferableValue[];
  /** Cancels the task: removed from the queue, or its worker terminated if already running. Rejects with signal.reason. */
  signal?: AbortSignal;
  /** Per-task timeout in ms, execution time only (queue wait and worker startup excluded). Overrides the global timeout; 0 disables it. */
  timeout?: number;
  /** Queue priority when all workers are busy (default 'normal'). */
  priority?: TaskPriority;
}

export interface BatchTask<T = any> extends TaskOptions<T> {
  name?: string;
}

export interface RetryOptions {
  attempts?: number;
  delay?: number;
  backoff?: number;
  /** Stops retrying (and any pending delay) when aborted. */
  signal?: AbortSignal;
  /** Timeout for each attempt; a timed-out attempt is retried. */
  timeout?: number;
  /** Queue priority of each attempt. */
  priority?: TaskPriority;
}

export interface RunAllOptions {
  /** Default signal for tasks that do not set their own. With `coalesce`, aborting rejects every task of each pending chunk. */
  signal?: AbortSignal;
  /** Default priority for tasks that do not set their own. */
  priority?: TaskPriority;
  /**
   * Sends many tasks per worker message, run sequentially in the worker, to cut per-message
   * overhead for sub-millisecond tasks. `true` picks the chunk size automatically (spreads the
   * tasks over all workers, at most 256 per message); a number is the maximum tasks per message.
   * The global timeout and `signal` apply per chunk. Tasks that set their own `signal`,
   * `timeout`, `priority` or `transfer` are dispatched individually. Default: off.
   */
  coalesce?: boolean | number;
}

export interface BatchOptions extends RunAllOptions {
  /** Called once per task. With `coalesce`, calls arrive in bursts as each chunk completes. */
  onProgress?: (progress: { completed: number; total: number; percentage: number }) => void;
}

/** Builds a context's env in a worker: a function, or 'MODULE:/abs/path' (exporting the init function, or the env value itself). */
export type ContextInit<E = any> = ((...args: any[]) => E | Promise<E>) | string;

export interface ContextOptions<E = any> {
  init: ContextInit<E>;
  /** Arguments passed to init. Must be structured-cloneable. */
  args?: any[];
  /** Run with the env in each worker holding it when the context is closed: a function or 'MODULE:/abs/path'. */
  dispose?: ((env: E) => void | Promise<void>) | string;
}

/** A context task receives the worker's env first, then its own args. */
export type ContextTaskFunction<E = any, T = any> = ((env: E, ...args: any[]) => T | Promise<T>) | string;

/** Same options as run(), with a task that receives the context env first. */
export interface ContextTaskOptions<E = any, T = any> extends Omit<TaskOptions<T>, 'task'> {
  task: ContextTaskFunction<E, T>;
}

/** Handle returned by createContext(); not constructible directly. */
export declare class TaskletsContext<E = any> {
  private constructor();
  readonly id: number;
  /** True once close() was called or the pool was shut down. */
  readonly closed: boolean;
  run<T = any>(options: ContextTaskOptions<E, T>): Promise<T>;
  run<T = any>(task: ContextTaskFunction<E, T>, ...args: any[]): Promise<T>;
  /** Rejects new tasks (code 'ERR_CONTEXT_CLOSED'), waits for submitted ones, then runs dispose and drops the env in every worker. */
  close(): Promise<void>;
}

export interface TaskletStats {
  activeTasks: number;
  activeWorkers: number;
  totalWorkers: number;
  queuedTasks: number;
  queuedByPriority: Record<TaskPriority, number>;
  idleWorkers: number;
  throughput: number;
  avgTaskTime: number;
  totalTasks: number;
  processedTasks: number;
  config: TaskletsConfig;
}

export declare class Tasklets {
  constructor(config?: TaskletsConfig);

  // Instance Methods
  run<T = any>(options: TaskOptions<T>): Promise<T>;
  run<T = any>(task: TaskFunction<T>, ...args: any[]): Promise<T>;
  runAll<T = any>(tasks: Array<TaskFunction<T> | TaskOptions<T>>, options?: RunAllOptions): Promise<Array<T>>;
  batch<T = any>(tasks: Array<TaskFunction<T> | BatchTask<T>>, options?: BatchOptions): Promise<Array<{ name: string; result?: T; error?: string; success: boolean }>>;
  retry<T = any>(task: TaskFunction<T>, options?: RetryOptions): Promise<T>;
  /** Creates long-lived per-worker state. Resolves once init has succeeded on one worker; rejects with code 'ERR_CONTEXT_INIT' if it fails. */
  createContext<E = any>(options: ContextOptions<E>): Promise<TaskletsContext<E>>;
  createContext<E = any>(init: ContextInit<E>, ...args: any[]): Promise<TaskletsContext<E>>;

  configure(config: TaskletsConfig): this;
  enableAdaptiveMode(): this;
  setWorkloadType(type: 'cpu' | 'io' | 'mixed'): this;

  getStats(): TaskletStats;
  getHealth(): { status: string; workers: number; memoryUsagePercent: number };

  /** Spawns workers up to `count` (default minWorkers) and resolves with the number of ready workers. */
  warmup(count?: number): Promise<number>;

  /** Terminates all workers. Running and queued tasks are rejected with code 'ERR_TASKLETS_TERMINATED'. */
  terminate(): Promise<void>;
  /** Emits 'shutdown', then terminate(). Running and queued tasks are rejected with code 'ERR_TASKLETS_TERMINATED'. */
  shutdown(): Promise<void>;

  // Static Methods (Singleton Proxy)
  static run<T = any>(options: TaskOptions<T>): Promise<T>;
  static run<T = any>(task: TaskFunction<T>, ...args: any[]): Promise<T>;
  static runAll<T = any>(tasks: Array<TaskFunction<T> | TaskOptions<T>>, options?: RunAllOptions): Promise<Array<T>>;
  static batch<T = any>(tasks: Array<TaskFunction<T> | BatchTask<T>>, options?: BatchOptions): Promise<Array<{ name: string; result?: T; error?: string; success: boolean }>>;
  static retry<T = any>(task: TaskFunction<T>, options?: RetryOptions): Promise<T>;
  static warmup(count?: number): Promise<number>;
  static createContext<E = any>(options: ContextOptions<E>): Promise<TaskletsContext<E>>;
  static createContext<E = any>(init: ContextInit<E>, ...args: any[]): Promise<TaskletsContext<E>>;
  static configure(config: TaskletsConfig): void;
  static enableAdaptiveMode(): void;
  static setWorkloadType(type: 'cpu' | 'io' | 'mixed'): void;
  static getStats(): TaskletStats;
  static getHealth(): any;
  static terminate(): Promise<void>;
  static shutdown(): Promise<void>;
}

export default Tasklets;