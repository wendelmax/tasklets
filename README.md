# Tasklets — Lightweight Parallelism for Node.js

Zero-dependency Worker Threads library. Offload CPU-intensive and synchronous I/O tasks to worker threads with a simple promise-based API.

```
npm install @wendelmax/tasklets
```

Requires **Node >= 22**.

## Quick Start

```js
const Tasklets = require('@wendelmax/tasklets');

// Singleton — no configuration needed for most cases
const result = await Tasklets.run(() => {
  let sum = 0;
  for (let i = 0; i < 1e7; i++) sum += Math.sqrt(i);
  return sum;
});

console.log(result); // 2.108185e10
```

Or create an isolated pool:

```js
const pool = new Tasklets({ maxWorkers: 4, logging: 'warn' });
const result = await pool.run(myTask, arg1, arg2);
await pool.shutdown();
```

## What's new in v3.1

- **Cancellation and precise timeouts:** `run({ task, signal, timeout })` accepts an `AbortSignal`, and timeouts count execution time only ([details](#run-task-args-signal-timeout-))
- **Task priority:** `'high'` / `'normal'` / `'low'` queues, with aging so low priority is never starved ([details](#task-priority))
- **Zero-copy transfer:** move large buffers to and from workers instead of copying them ([details](#run-task-args-transfer--zero-copy-buffers))
- **Coalescing:** `runAll(tasks, { coalesce: true })` packs many small tasks per worker message, up to ~10x throughput for sub-millisecond tasks ([details](#coalescing-small-tasks))
- **Worker contexts:** `createContext(init)` keeps expensive state (models, connections, lookup tables) alive in workers across tasks ([details](#createcontextinit-args--worker-contexts))
- **Warm pools that exit cleanly:** new pools spawn `minWorkers` up front, `warmup()` waits for them, and idle workers no longer keep the process alive ([details](#warmupcount))
- **Container-aware sizing:** memory limits and CPU count come from cgroups (`process.constrainedMemory()`, `os.availableParallelism()`)

**Behavior changes from 3.0:**

- `shutdown()` rejects running and queued tasks with `code: 'ERR_TASKLETS_TERMINATED'` instead of leaving their promises pending forever. Handle those rejections (see [`shutdown()`](#shutdown)).
- `new Tasklets()` spawns `minWorkers` (default 1) workers immediately. Pass `prewarm: false` (or `minWorkers: 0`) to keep a pool lazy. The default singleton stays lazy.
- Idle workers are `unref()`'d: a script exits once its tasks finish, without calling `shutdown()`.

## Why v3.0?

Complete rewrite from v2.x focused on performance, maintainability, and Node 22+ features.

- **O(1) idle worker dispatch** — idle workers tracked in a Set, not an array scan
- **WeakMap worker lookup** — message handler resolves workers by reference, no linear search
- **Ring-buffer priority queue** — one FIFO ring per priority level, dequeued by incrementing an offset instead of `Array.shift()`
- **Function string cache** — repeated `run()` calls with the same function object skip `toString()`
- **Ring-buffer metrics** — rolling execution-time window uses a pre-allocated ring buffer

## Core API

### `run(task, ...args)`

Execute a function in a worker thread. The function must be self-contained — closures do not cross the thread boundary.

```js
await Tasklets.run((a, b) => a + b, 3, 4); // 7
```

Strings are also accepted (see [MODULE: prefix](#module-prefix)):

```js
await Tasklets.run('MODULE:./path/to/module.js', arg);
```

### `run({ task, args, signal, timeout })`

Options form, for cancellation and per-task timeouts:

```js
const controller = new AbortController();

const promise = Tasklets.run({
  task: (n) => heavyComputation(n),
  args: [42],
  signal: controller.signal, // or AbortSignal.timeout(5000)
  timeout: 2000,             // overrides the global timeout; 0 disables it
});

controller.abort(); // rejects with signal.reason (an AbortError by default)
```

- A queued task is removed from the queue; a running one has its worker terminated (the only way to stop synchronous code). The pool spawns a fresh worker on demand.
- `timeout` counts execution time only: time waiting in the queue and worker thread startup are excluded. A timeout rejects with an `Error` whose `name` is `'TimeoutError'` and `code` is `'ERR_TASK_TIMEOUT'`.
- `runAll(tasks, { signal })`, `batch(tasks, { signal })` and `retry(task, { signal, timeout })` accept the same options; task objects in `runAll`/`batch` may set their own `signal`, `timeout`, `priority` and `transfer`.

### Task priority

When every worker is busy, queued tasks are served by priority (`'high'` > `'normal'` > `'low'`), FIFO within a level. The default is `'normal'`, so code that sets no priority keeps strict FIFO order.

```js
Tasklets.run({ task: healthCheck, priority: 'high' });          // jumps ahead of queued work
Tasklets.batch(reportJobs, { priority: 'low' });                 // default for the whole batch
Tasklets.runAll([a, { task: b, priority: 'high' }], { priority: 'low' });
```

Low priority is delayed but never starved: a lower level that has been passed over `priorityAging` times in a row (default `10`) gets the next free worker. Set `priorityAging: 0` for strict priority. `getStats().queuedByPriority` shows the backlog per level.


### `run({ task, args, transfer })` — zero-copy buffers

Arguments are copied into the worker (structured clone). For large `ArrayBuffer`s, typed arrays, `DataView`s or `Buffer`s, list them in `transfer` to move them instead of copying:

```js
const pixels = new Uint8Array(64 * 1024 * 1024);

const result = await Tasklets.run({
  task: ({ pixels }) => {
    const out = new Float64Array(pixels.length);
    // ...fill out...
    return transfer(out, [out]); // send the result back without copying too
  },
  args: [{ pixels }],  // transferred objects can be nested anywhere in args
  transfer: [pixels],
});

pixels.byteLength; // 0: the buffer now belongs to the worker
```

- **Treat transferred buffers as gone as soon as you call `run()`.** They are detached when the task is dispatched to a worker (a queued task keeps them until then; if it is aborted or times out while still queued, they stay usable).
- Entries may be `ArrayBuffer`s or views; a view transfers its whole underlying buffer. The list is validated up front and `run()` rejects with a `TypeError`, dispatching nothing, for a `SharedArrayBuffer` (already shared without copying: just pass it in `args`), an already detached buffer, anything not transferable, or a view that doesn't span its whole buffer. The last case includes small `Buffer.from()`/`Buffer.allocUnsafe()` buffers, which live in Node's shared pool: use `Buffer.alloc()` or copy into a standalone `ArrayBuffer`.
- Inside a function task, `transfer(value, list)` returns `value` to the caller with the buffers in `list` transferred rather than copied. `MODULE:` tasks get the same helper with `require('@wendelmax/tasklets/transfer')`. Plain return values are still copied.
- `runAll`/`batch` task objects accept `transfer`; `retry()` does not (a retried attempt would receive detached buffers).

Run `node benches/transfer.js` to compare: on a 64 MB round trip, transferring is about 50x faster than copying and peaks roughly 270 MB lower in RSS.

### `runAll(tasks, options?)`

Dispatch multiple tasks in parallel:

```js
const [a, b] = await Tasklets.runAll([
  () => 1 + 1,
  () => 2 + 2,
]);
```

#### Coalescing small tasks

Every task normally costs one worker round-trip (serialize, authenticate, deserialize, reply). For sub-millisecond tasks that fixed cost dominates. `coalesce` packs many tasks into one message; the worker runs them sequentially and replies with all their results at once:

```js
const squares = await Tasklets.runAll(
  numbers.map(n => ({ task: (x) => x * x, args: [n] })),
  { coalesce: true } // or a number: max tasks per message
);
```

- `true` picks the chunk size for you: the tasks are split into about 4 chunks per worker (at most 256 tasks per message), so every worker gets work. A number sets the maximum tasks per message.
- Results, per-task errors and order are exactly as without `coalesce`: a failing task only fails its own slot. A function shared by many tasks is sent once per message.
- A chunk is one unit of work for the pool: the global `timeout` measures the whole chunk, and aborting `signal` (or `shutdown()`) rejects every task of each pending chunk. A task that crashes its worker fails its chunk.
- Chunks are queued with the call's default `priority`. Tasks that set their own `signal`, `timeout`, `priority` or `transfer` are dispatched individually, so those options keep working.
- Coalesced tasks can still return results with [`transfer(value, list)`](#run-task-args-transfer--zero-copy-buffers).
- Tasks in a chunk run one after another, even async ones. Keep `coalesce` for many short tasks; long tasks gain nothing from it.
- `batch(tasks, { coalesce })` works the same; `onProgress` is still called once per task, but the calls arrive in bursts as each chunk completes.

### `batch(tasks, options?)`

Run a set of named tasks with progress tracking (accepts `signal` and [`coalesce`](#coalescing-small-tasks) like `runAll`):

```js
const results = await Tasklets.batch(
  data.map(item => ({
    name: `task-${item.id}`,
    task: (x) => process(x),
    args: [item],
  })),
  {
    onProgress: ({ completed, total, percentage }) =>
      console.log(`${percentage.toFixed(0)}% done`),
  }
);
// [{ name, result, success }, ...]
```

### `retry(task, options?)`

Automatically retry on failure:

```js
const result = await Tasklets.retry(unstableTask, {
  attempts: 5,
  delay: 200,
  backoff: 2,      // 200, 400, 800, 1600ms
  timeout: 1000,   // per attempt; timed-out attempts are retried
  signal,          // aborting stops retrying immediately
});
```

### `createContext(init, ...args)` — worker contexts

Keep expensive state (an ML model, a DB connection, a parsed config, a lookup table) alive inside the workers across tasks, instead of rebuilding it in every task:

```js
const ctx = await Tasklets.createContext(
  (size) => ({ table: buildTable(size) }), // init: runs once per worker
  1_000_000                                 // init args
);

const result = await ctx.run((env, input) => env.table[input], 42); // task(env, ...args)
await ctx.close();
```

Options form, with a cleanup hook:

```js
const db = await pool.createContext({
  init: `MODULE:${path.resolve('./workers/db-init.cjs')}`, // may require() dependencies
  args: [connectionString],
  dispose: `MODULE:${path.resolve('./workers/db-close.cjs')}`, // dispose(env)
});

await db.run({ task: 'MODULE:/abs/path/query.cjs', args: [sql], timeout: 5000 });
```

How it works:

- **Per worker, lazily.** A context is not pinned to one worker, so its tasks still run in parallel. The first time a worker runs a task of the context, it runs `init(...args)` (awaited), keeps the result as `env`, then runs `task(env, ...args)`. Later tasks on that worker reuse `env`; the init source is only sent to workers that do not have it yet. With N workers there can be **up to N copies** of the state.
- **Eager first init.** `createContext()` resolves once the context has been initialized on one worker, so a broken `init` rejects right away (it waits for a free worker like any task, and is subject to the global `timeout`).
- **`init`** is a self-contained function or a `'MODULE:/abs/path'` string. `require` is not available inside function tasks, so load dependencies with `MODULE:`: the module exports the init function, or any non-function value, which is then used as `env` directly. `allowedModules` applies.
- **Init failures.** If `init` throws in a worker, the task rejects with `Context initialization failed: <original message>` and `code: 'ERR_CONTEXT_INIT'`. Nothing is cached, so the next task on that worker retries the init.
- **Lost workers.** A worker terminated by a timeout, an abort, a crash or idle scale-down loses its `env` (`dispose` does not run); the next worker that runs a task of the context initializes it again. Init time counts toward the `timeout` of the task that triggers it.
- **`ctx.run(task, ...args)` / `ctx.run({ task, args, signal, timeout, priority, transfer })`** behave like `run()`: same queueing and `priority`, timeouts, `AbortSignal`, zero-copy `transfer` (in both directions) and shutdown rejection. `task` may also be a `MODULE:` string; it is called as `task(env, ...args)`.
- **`ctx.close()`** rejects new `ctx.run()` calls with `code: 'ERR_CONTEXT_CLOSED'`, waits for the tasks already submitted (queued or running) to settle, then runs `dispose(env)` and drops the state in every worker that holds it. It rejects with `code: 'ERR_CONTEXT_DISPOSE'` if a `dispose` throws. Calling it again returns the same promise.
- **`shutdown()`** closes all contexts: their pending tasks are rejected with `ERR_TASKLETS_TERMINATED` and the workers' state is freed with the threads, without running `dispose`. Call `ctx.close()` before `shutdown()` when cleanup matters.

See [`docs/examples/advanced/04-worker-context.js`](docs/examples/advanced/04-worker-context.js).

### `configure(config)`

Update pool settings at runtime:

```js
Tasklets.configure({
  maxWorkers: 8,
  minWorkers: 2,
  timeout: 10000,          // kill tasks exceeding 10s
  workload: 'cpu',         // 'cpu' | 'io' | 'mixed'
  adaptive: true,          // auto-scale with system load
  maxMemory: 80,           // % – block spawning above this
  logging: 'warn',         // 'debug' | 'info' | 'warn' | 'error' | 'none'
  allowedModules: ['./workers'],
});
```

### `getStats()` / `getHealth()`

```js
console.log(Tasklets.getStats());
// { activeTasks, activeWorkers, totalWorkers, queuedTasks,
//   queuedByPriority: { high, normal, low },
//   idleWorkers, throughput, avgTaskTime, totalTasks,
//   processedTasks, config }

console.log(Tasklets.getHealth());
// { status: 'healthy', workers: 3, memoryUsagePercent: 62.1 }
```

### `warmup(count?)`

A new pool spawns `minWorkers` workers right away. `warmup()` waits until they are running, which removes thread startup latency from the first task:

```js
const pool = new Tasklets({ minWorkers: 4 });
await pool.warmup();      // resolves with the number of ready workers
await Tasklets.warmup(2); // the default singleton is lazy; warm it explicitly
```

### `shutdown()`

Idle workers never keep the process alive, so a script exits on its own once its tasks finish. Call `shutdown()` to release workers early, for example in a long-running server.

Terminate all workers. Tasks still running or queued are rejected with an `Error` whose `code` is `'ERR_TASKLETS_TERMINATED'`, so no promise is left pending forever:

```js
const pending = Tasklets.run(longTask).catch(err => {
  if (err.code === 'ERR_TASKLETS_TERMINATED') return null; // cancelled by shutdown
  throw err;
});

await Tasklets.shutdown();
```

> Handle those promises (or await what you started) before calling `shutdown()`: an unhandled rejection terminates the process under Node's default `--unhandled-rejections=throw`.

---

## Patterns & Best Practices

### 1. Self-contained tasks

The task function is **stringified** and `new Function()`-deserialized inside the worker. It does not capture its closure. Pass everything as arguments:

```js
// Good
await Tasklets.run((x, y) => x + y, a, b);

// Bad — `ctx` will be undefined inside the worker
await Tasklets.run(() => ctx.doWork());
```

### 2. Offload synchronous I/O

Use the `MODULE:` prefix to load Node.js built-ins inside a worker:

```js
// Slow — blocks the event loop
fs.readFileSync('/large/file');

// Fast — offloads blocking I/O to a worker
const content = await Tasklets.run('MODULE:fs', 'readFileSync', '/large/file');
```

Works with any module that exports a callable:

```js
// Write a helper
// helpers/read-csv.js
module.exports = (path) => require('fs').readFileSync(path, 'utf8').split('\n');

// Use it
const lines = await Tasklets.run('MODULE:./helpers/read-csv.js', '/data/file.csv');
```

### 3. Batch large workloads

`batch()` with progress tracking is ideal for map-style parallelism:

```js
const BATCH = items.map(item => ({
  name: `img-${item.id}`,
  task: (img) => sharp(img).resize(300, 300).toBuffer(),
  args: [item.data],
}));

const results = await Tasklets.batch(BATCH, {
  onProgress: (p) => console.log(`${p.completed}/${p.total}`),
});
```

### 4. Reuse function references for caching

Passing the **same function object** to `run()` repeatedly enables the internal string cache:

```js
const add = (a, b) => a + b;

// First call: toString() + cache
await Tasklets.run(add, 1, 2);
// Second call: cache hit, no toString()
await Tasklets.run(add, 3, 4);
// Third call: cache hit
await Tasklets.run(add, 5, 6);
```

### 5. Configure workload type

```js
Tasklets.setWorkloadType('cpu'); // longer idle timeout (10s) — keep workers warm
Tasklets.setWorkloadType('io');  // shorter idle timeout (2s) — reclaim quickly
Tasklets.setWorkloadType('mixed'); // default (5s)
```

### 6. Memory safety

Built-in protection even without explicit config. Memory is measured against the container's limit (cgroups) when there is one, otherwise against the host's RAM:

| Free RAM | Behavior |
|----------|----------|
| < 5%     | Pool capped at **1 worker** |
| < 15%    | Pool capped at **70%** of configured max |
| >= 15%   | Normal operation |

Set `maxMemory` for an explicit ceiling:

```js
new Tasklets({ maxMemory: 80 }); // block spawning above 80% used
```

### 7. Error handling

Errors inside workers are propagated as rejected promises:

```js
try {
  await Tasklets.run(() => { throw new Error('boom'); });
} catch (err) {
  console.log(err.message); // 'boom'
}
```

Errors raised by the pool itself carry a `code` (or `name`) you can branch on:

| `code` / `name` | Raised when |
|-----------------|-------------|
| `ERR_TASK_TIMEOUT` (`name: 'TimeoutError'`) | A task exceeded its `timeout` |
| `signal.reason` (`name: 'AbortError'` by default) | The task's `AbortSignal` was aborted |
| `ERR_TASKLETS_TERMINATED` | The pool was shut down while the task was running or queued |
| `ERR_CONTEXT_INIT` | A worker context's `init` threw |
| `ERR_CONTEXT_CLOSED` | `ctx.run()` after `ctx.close()` |
| `ERR_CONTEXT_DISPOSE` | A context's `dispose` threw during `ctx.close()` |

`batch()` captures per-task errors instead of failing fast:

```js
const results = await Tasklets.batch([...]);
results.forEach(r => {
  if (!r.success) console.error(`Task ${r.name} failed:`, r.error);
});
```

### 8. Argument restrictions

Functions and Symbols cannot cross the thread boundary:

```js
await Tasklets.run(myTask, () => {});    // TypeError
await Tasklets.run(myTask, Symbol('a')); // TypeError
```

BigInt and Symbol return values are also rejected.

### 9. Singleton vs. instance

The module default export is the `Tasklets` class. Static methods operate on a hidden default instance:

```js
Tasklets.run(...);       // singleton — convenient
new Tasklets({...});     // isolated pool — when you need separate configs
```

Both share the same interface.

---

## Configuration Reference

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `maxWorkers` | `number` \| `'auto'` | CPU count | Max worker threads |
| `minWorkers` | `number` | `1` | Workers kept warm; spawned on pool creation (0 = fully lazy) |
| `prewarm` | `boolean` | `true` | Spawn `minWorkers` eagerly (default singleton: `false`) |
| `idleTimeout` | `number` | `5000` | ms before killing idle workers |
| `timeout` | `number` | `0` | Global task timeout in ms, execution time only (0 = no limit). Overridable per task |
| `logging` | `string` | `'error'` | `'debug'` \| `'info'` \| `'warn'` \| `'error'` \| `'none'` |
| `workload` | `string` | `'mixed'` | `'cpu'` \| `'io'` \| `'mixed'` |
| `adaptive` | `boolean` | `false` | Auto-scale based on system load |
| `maxMemory` | `number` | `0` | Max memory % before blocking spawns (0 = no limit) |
| `allowedModules` | `string[]` | `null` | Allowlist for `MODULE:` paths |
| `priorityAging` | `number` | `10` | Serve a lower priority after it was skipped this many times (0 = strict priority) |

---

## Benchmarks

Run the benchmarks yourself:

```sh
node benches/overhead.js              # per-task overhead
node benches/crypto-hash.js           # CPU-bound throughput
node benches/optimization-benchmark.js # 1000-task batch
node benches/scaling-test.js          # pool scaling behaviour
node benches/sync-io-comparison.js    # file I/O offloading
node benches/coalesce.js              # small-task throughput with coalescing
```

For three-way comparisons (blocking vs raw workers vs Tasklets), see:
- [ErickWendel/parallelizing-nodejs-ops](https://github.com/ErickWendel/parallelizing-nodejs-ops) — blocking baseline
- [wendelmax/parallelizing-nodejs-ops](https://github.com/wendelmax/parallelizing-nodejs-ops) — Tasklets version

---

## Architecture

The `Tasklets` pool runs on your main thread. Workers are plain Node.js `Worker` threads.

```
run(fn, args)
  │
  ├─ idle worker ready? ──Yes──→  authenticate
  │   (Set lookup, O(1))           deserialize
  │                                execute fn
  │   ←───────────────────────     postMessage(result)
  │
  └─ all busy? ──Yes──→ enqueue by priority
      (ring buffer per level, O(1))  dispatch when worker frees
```

**Data structures** on the main thread:

| Structure | Type | Purpose |
|-----------|------|---------|
| `idleWorkers` | `Set` | O(1) idle worker lookup |
| `workerMap` | `WeakMap` | Resolves worker by thread reference |
| `fnCache` | `WeakMap` | Caches `toString()` for reused functions |
| `taskQueue` | `PriorityQueue` | One ring buffer per priority level (no `shift()` reindexing), with aging |
| `activeTasks` | `Map` | In-flight task tracking |

Each worker also caches compiled task functions by source (bounded `Map`, 256 entries), so a reused function is compiled once per worker instead of once per task.

- **Fast Path**: dispatch immediately when a worker is idle (no queuing)
- **Slow Path**: enqueue when all workers busy, dispatch as soon as one frees up
- **Coalesced chunks**: with `coalesce`, one message carries many tasks; the worker runs them in order and replies once
- **Worker contexts**: each worker keeps a `Map` of context id → `env`; the init source is sent only to workers that do not have it yet
- **Process lifetime**: idle workers are `unref()`'d and re-`ref()`'d when they get work, so an idle pool never keeps the process alive
- **Secret auth**: each pool generates a random 32-byte hex token; workers validate every message

---

## License

MIT — see [LICENSE](LICENSE).
