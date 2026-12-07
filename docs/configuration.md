# Configuration

Tasklets works out of the box with sensible defaults, but you can customize every aspect of the worker pool.

## Quick Start

```javascript
const Tasklets = require('@wendelmax/tasklets');
const tasklets = new Tasklets();

tasklets.configure({
    maxWorkers: 8,
    minWorkers: 4,
    workload: 'io',
    adaptive: true,
    timeout: 10000,
    maxMemory: 80,
    logging: 'warn',
    allowedModules: ['/usr/src/app/workers']
});
```

For advanced features, see:
- [Adaptive Scaling](adaptive.md)
- [Metrics & Monitoring](metrics.md)

## Options Reference

### `maxWorkers`
- **Type:** `number | 'auto'`
- **Default:** `os.availableParallelism()`

Maximum number of worker threads in the pool. Use `'auto'` to set based on the CPUs available to the process (respects CPU affinity, always at least 1).

```javascript
tasklets.configure({ maxWorkers: 4 });
tasklets.configure({ maxWorkers: 'auto' }); // same as os.availableParallelism()
```

---

### `minWorkers`
- **Type:** `number`
- **Default:** `1`

Number of workers kept warm in the pool. A new pool spawns them immediately (see `prewarm`), so the first task does not pay thread startup latency, and workers lost to timeouts, aborts or crashes are replenished. Set `0` for a fully lazy pool.

Idle workers never keep the process alive: a script can exit without calling `shutdown()`.

```javascript
tasklets.configure({ minWorkers: 4 }); // always keep 4 workers ready
const lazy = new Tasklets({ minWorkers: 0 }); // spawn only on demand
```

To wait until the workers are actually running (e.g. before serving traffic or benchmarking):

```javascript
const pool = new Tasklets({ minWorkers: 4 });
await pool.warmup(); // resolves with the number of ready workers
```

---

### `prewarm`
- **Type:** `boolean`
- **Default:** `true` (`false` for the default singleton)

Spawn `minWorkers` eagerly when the pool is created or reconfigured, and replenish them during maintenance. The default singleton (`Tasklets.run()`) is lazy so that requiring the library never spawns threads; call `Tasklets.warmup()` to warm it explicitly.

---

### `idleTimeout`
- **Type:** `number` (milliseconds)
- **Default:** `5000`

Time in milliseconds before an idle worker is terminated. Workers above `minWorkers` are cleaned up after this period of inactivity.

> **Note:** The `workload` option overrides this value with optimized defaults.

---

### `workload`
- **Type:** `'cpu' | 'io' | 'mixed'`
- **Default:** `'mixed'`

Optimizes the scheduler idle timeout based on your workload type:

| Value | Idle Timeout | Best For |
|-------|-------------|----------|
| `'cpu'` | 10,000ms | CPU-bound tasks (math, crypto, parsing) |
| `'io'` | 2,000ms | I/O-bound tasks (database, file system, network) |
| `'mixed'` | 5,000ms | General purpose workloads |

```javascript
tasklets.configure({ workload: 'cpu' }); // keep workers alive longer
tasklets.configure({ workload: 'io' });  // recycle workers faster
```

---

### `adaptive`
- **Type:** `boolean`
- **Default:** `false`

Enables adaptive auto-scaling. When active, the pool monitors system load and adjusts the number of workers dynamically, scaling up under heavy load and scaling down when idle.

```javascript
tasklets.configure({ adaptive: true });
```

---

### `timeout`
- **Type:** `number` (milliseconds)
- **Default:** `0` (disabled)

Global task timeout. If a task runs longer than this, it is rejected with a `"Task timed out"` error (`name: 'TimeoutError'`, `code: 'ERR_TASK_TIMEOUT'`) and the stuck worker is terminated.

The timer is per task and fires on time. It measures execution time: it starts when the task reaches a running worker, so neither time spent waiting in the queue nor worker thread startup counts.

```javascript
tasklets.configure({ timeout: 5000 }); // reject tasks after 5 seconds
```

```javascript
try {
    await tasklets.run(() => { while(true) {} }); // infinite loop
} catch (err) {
    console.error(err.message); // "Task timed out after 5000ms"
}
```

Override it per task, or cancel with an `AbortSignal`:

```javascript
await tasklets.run({ task: slowTask, timeout: 30000 }); // this task gets 30s
await tasklets.run({ task: slowTask, timeout: 0 });     // no timeout for this task

const controller = new AbortController();
tasklets.run({ task: slowTask, signal: controller.signal });
controller.abort(); // rejects with signal.reason
```

With `runAll(tasks, { coalesce })` or `batch(tasks, { coalesce })`, several tasks travel in one worker message and the global timeout applies to that whole chunk: if it expires, every task of the chunk rejects with the timeout error. Tasks that set their own `timeout` or `signal` are dispatched individually and keep their own limits.

---

### `maxMemory`
- **Type:** `number` (percentage, 0-100)
- **Default:** `0` (disabled)

Maximum system memory usage percentage. When the system memory exceeds this threshold, new workers will not be spawned. Existing workers continue to operate normally.

```javascript
tasklets.configure({ maxMemory: 80 }); // block new workers above 80% memory
```

The check is container-aware: it uses `process.constrainedMemory()` and `process.availableMemory()`, so inside Docker, Kubernetes or any cgroup-limited environment the percentage is relative to the container's memory limit, not the host's RAM. Without a limit it falls back to the host totals.

> **Note on Safety:** Even if set to `0`, Tasklets has internal safety thresholds. If free memory (relative to the container limit, when there is one) drops below **15%**, it slows down new worker spawning. If it drops below **5%**, it limits the pool to **1 worker** maximum to prevent Out Of Memory (OOM) crashes. Setting `maxMemory` allows you to define a stricter limit.

---

### `priorityAging`
- **Type:** `number` (non-negative integer)
- **Default:** `10`

Tasks that wait in the queue are served by priority (`'high'` > `'normal'` > `'low'`, set per task with `run({ task, priority })` or as a default in `runAll`/`batch`/`retry` options). To keep low-priority work from starving, a lower level that has been passed over `priorityAging` times in a row is served next. `0` disables aging (strict priority).

```javascript
tasklets.configure({ priorityAging: 5 }); // low priority gets a turn after 5 skips
tasklets.run({ task: urgentFn, priority: 'high' });
```

---

### `logging`
- **Type:** `'debug' | 'info' | 'warn' | 'error' | 'none'`
- **Default:** `'error'`

Controls the verbosity of internal logging. Messages below the configured level are suppressed.

| Level | Shows |
|-------|-------|
| `'debug'` | Everything (worker spawn/terminate, task dispatch) |
| `'info'` | Info, warnings, and errors |
| `'warn'` | Warnings and errors (timeouts, memory limits) |
| `'error'` | Errors only (worker crashes, exit codes) |
| `'none'` | Silent mode |

```javascript
tasklets.configure({ logging: 'debug' });
// [tasklets:debug] Spawning worker 1/8
// [tasklets:debug] Terminating idle worker (idle for 5023ms)
// [tasklets:warn] Task 3 timed out after 5001ms (limit: 5000ms)
```

---

## Using MODULE: Prefix

Functions passed to `run()` are serialized via `.toString()` and executed inside a worker thread using `new Function()`. This means they **cannot** use `require()` or access the module system.

For tasks that need external packages (e.g., database drivers), create a CJS module and reference it with the `MODULE:` prefix:

```javascript
// insert-worker.cjs
const { Client } = require('pg');

module.exports = async function(items) {
    const client = new Client({ host: 'localhost', database: 'mydb' });
    await client.connect();
    for (const item of items) {
        await client.query('INSERT INTO users (name) VALUES ($1)', [item.name]);
    }
    await client.end();
    return items.length;
};
```

```javascript
// main.js
const path = require('path');
const workerPath = `MODULE:${path.resolve('./insert-worker.cjs')}`;

const count = await tasklets.run(workerPath, items);
console.log(`Inserted ${count} items`);
```

### Why MODULE: ?

| Approach | `require()` | Closures | Best For |
|----------|------------|----------|----------|
| Direct function | No | No | CPU-bound (math, parsing) |
| `MODULE:` prefix | Yes | No | I/O-bound (database, network) |

---

## Argument Validation

Tasklets validates arguments before sending them to workers. The following types are **not serializable** and will throw an error:

- **Functions** — cannot be cloned via `postMessage`
- **Symbols** — not supported by the Structured Clone Algorithm

```javascript
// This will throw an error
await tasklets.run(myTask, () => 'callback');
// Error: "Argument at index 0 is a function..."

// Pass plain data instead
await tasklets.run(myTask, { key: 'value' }, [1, 2, 3]);
```

### Transferring large buffers (`transfer`)

Arguments are copied with the Structured Clone Algorithm. To move large binary data instead, use the options form of `run()` (or task objects in `runAll`/`batch`) and list the buffers in `transfer`:

```javascript
const data = new Float64Array(8_000_000);

const total = await tasklets.run({
    task: (values) => values.reduce((a, b) => a + b, 0),
    args: [data],
    transfer: [data],
});

data.length; // 0: the buffer was moved to the worker
```

Rules:

- Entries can be `ArrayBuffer`s or views (`TypedArray`, `DataView`, `Buffer`); a view transfers its underlying buffer. They may be nested anywhere inside `args`.
- Ownership moves when the task is dispatched to a worker. Treat transferred buffers as gone as soon as you call `run()`; only a task aborted or timed out while still queued leaves them usable.
- `run()` validates the list before dispatching anything and rejects with a `TypeError` for:
  - a `SharedArrayBuffer`: it is already shared with workers without copying, so pass it in `args` only;
  - a detached buffer (already transferred);
  - a view that does not span its whole `ArrayBuffer`, such as a `subarray()` or a small `Buffer.from()`/`Buffer.allocUnsafe()` buffer from Node's internal pool, since transferring it would detach unrelated data. Use `Buffer.alloc()` or copy into a standalone `ArrayBuffer`;
  - any other value.
- `retry()` does not accept `transfer`: retried attempts would receive detached buffers.

Results are copied back too. A function task can return a value without copying by calling the `transfer(value, list)` helper, which is available inside every function task:

```javascript
const image = await tasklets.run((width, height) => {
    const out = new Uint8ClampedArray(width * height * 4);
    // ...render...
    return transfer(out, [out]);
}, 4096, 4096);
```

`transfer` is injected by the worker, so it needs no import. TypeScript users can declare it with `declare const transfer: import('@wendelmax/tasklets').TransferResultFunction;`. `MODULE:` tasks require the same helper:

```javascript
// render-worker.cjs
const { transfer } = require('@wendelmax/tasklets/transfer');

module.exports = (size) => {
    const out = new Uint8Array(size);
    return transfer(out, [out]);
};
```

The BigInt/Symbol result restrictions still apply to the wrapped value. See `benches/transfer.js` for a copy vs. transfer comparison.

---

## Passing Class Instances (Beans / Services)

Worker threads run in a completely isolated V8 context. Arguments are transferred via the [Structured Clone Algorithm](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm), which copies **only plain data** — class methods, prototype chains, getters, and non-serializable handles (like database connections) are **not** preserved.

```javascript
class UserService {
    constructor(db) { this.db = db; }
    getUser(id) { return this.db.query('SELECT * FROM users WHERE id = ?', [id]); }
}

const svc = new UserService(db);

// svc is cloned as a plain object – methods are lost inside the worker
await tasklets.run((service) => {
    service.getUser(1); // TypeError: service.getUser is not a function
}, svc);
```

### Workaround 1 — Pass only plain data

Extract the serializable data your task actually needs and pass it as plain arguments:

```javascript
// Pass only what the worker needs as plain values
await tasklets.run((userId) => {
    // self-contained CPU work on the id
    return userId * 2;
}, userId);
```

### Workaround 2 — Use the `MODULE:` prefix

When a task truly needs a service (database, file system, external API), create a dedicated worker module. The module is `require()`-d fresh inside the worker, so it can instantiate its own connections and services:

```javascript
// workers/user-worker.cjs
const { Client } = require('pg');

module.exports = async function(userId) {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const { rows } = await client.query('SELECT * FROM users WHERE id = $1', [userId]);
    await client.end();
    return rows[0];
};
```

```javascript
// main.js
const path = require('path');

const result = await tasklets.run(
    `MODULE:${path.resolve('./workers/user-worker.cjs')}`,
    userId
);
console.log('User:', result);
```

> **Why does this work?** The worker module is loaded with `require()` inside the worker thread, giving it access to the full Node.js module system, environment variables, and the ability to create its own connection pools or service instances.

### Workaround 3 — Keep the service alive with a worker context

Workaround 2 connects on every task. A worker context builds the service once per worker and hands it to every task as `env`:

```javascript
// workers/db-init.cjs — the export is the init function
const { Client } = require('pg');

module.exports = async function(connectionString) {
    const client = new Client({ connectionString });
    await client.connect();
    return { client };
};

// workers/db-close.cjs — the export is the dispose function
module.exports = (env) => env.client.end();
```

```javascript
// main.js
const path = require('path');

const db = await tasklets.createContext({
    init: `MODULE:${path.resolve('./workers/db-init.cjs')}`,
    args: [process.env.DATABASE_URL],
    dispose: `MODULE:${path.resolve('./workers/db-close.cjs')}`
});

// Inline tasks get the env as their first argument; `env.client` keeps its methods
// because it never leaves the worker.
const user = await db.run(async (env, id) => {
    const { rows } = await env.client.query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0];
}, userId);

await db.close(); // runs dispose in every worker holding a connection
```

Each worker that runs a task of the context opens its own connection (up to `maxWorkers` connections). Both paths must be listed in `allowedModules` when it is set. See [worker contexts](../README.md#createcontextinit-args--worker-contexts) for the full semantics.

### Summary

| Scenario | Recommended Approach |
|---|---|
| Pure CPU work (math, parsing) | Inline function with plain arguments |
| Needs `require()` / external packages | `MODULE:` prefix |
| Needs a database / service connection | `MODULE:` prefix (instantiate inside worker) |
| Expensive state reused across tasks (model, connection, table) | Worker context (`createContext`) |
| Class instance with only data properties | Pass as a plain object `{ ...bean }` |

---

### `allowedModules`
- **Type:** `string[]`
- **Default:** `null` (everything allowed)

A security allowlist for the `MODULE:` prefix. If defined, any path used with `MODULE:` must start with one of the strings in this array.

```javascript
tasklets.configure({ 
    allowedModules: [path.join(__dirname, 'workers')] 
});

// Allowed
await tasklets.run(`MODULE:${path.join(__dirname, 'workers/db.js')}`);

// Throws Security Error
await tasklets.run(`MODULE:/etc/passwd`);
```

---

## Static Proxy Methods

For convenience, `Tasklets` exports static versions of its configuration and runner methods that operate on a **default singleton pool**.

```javascript
const Tasklets = require('@wendelmax/tasklets');

// These are equivalent:
Tasklets.configure({ maxWorkers: 4 });
Tasklets.run(() => Math.random());
Tasklets.enableAdaptiveMode();
Tasklets.setWorkloadType('cpu');
await Tasklets.warmup();                     // spawn and wait for minWorkers
const ctx = await Tasklets.createContext(init); // worker context on the singleton
Tasklets.shutdown();
```
