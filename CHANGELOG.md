# Changelog

All notable changes to `@wendelmax/tasklets` are documented here. The project follows [Semantic Versioning](https://semver.org/).

## 3.1.0

### Added

- **Cancellation and per-task timeouts** (#24): `run({ task, args, signal, timeout })`. An `AbortSignal` removes a queued task or terminates the worker running it. Timeouts measure execution time only, excluding queue wait and worker startup, and reject with `code: 'ERR_TASK_TIMEOUT'`. `runAll`, `batch` and `retry` accept the same options.
- **Task priority** (#27): `priority: 'high' | 'normal' | 'low'` on `run()`, `runAll()`, `batch()` and `retry()`. One ring buffer per level, plus `priorityAging` (default `10`) so lower levels are never starved. `getStats().queuedByPriority` reports the backlog per level.
- **Zero-copy transfer** (#28): `run({ task, args, transfer })` moves `ArrayBuffer`s, typed arrays and `Buffer`s to the worker instead of copying them. Tasks return results without copying through `transfer(value, list)`; `MODULE:` tasks use `require('@wendelmax/tasklets/transfer')`.
- **Coalescing** (#30): `runAll(tasks, { coalesce: true | n })` and `batch(tasks, { coalesce })` pack many small tasks into each worker message. With sub-millisecond tasks, throughput goes from ~210k to ~1.8–2.4M tasks/s.
- **Worker contexts** (#29): `createContext(init, ...args)` keeps state alive in workers across tasks, such as models, connections or lookup tables. `ctx.run(task)` calls `task(env, ...args)` and `ctx.close()` runs `dispose(env)`. Error codes are `ERR_CONTEXT_INIT`, `ERR_CONTEXT_CLOSED` and `ERR_CONTEXT_DISPOSE`.
- **Warm pools** (#26): new pools spawn `minWorkers` immediately (`prewarm`, default `true`), and `warmup(count?)` waits until they are running.
- **Worker compile cache:** each worker caches compiled task functions by source (256 entries), so a reused function is compiled once per worker.

### Changed

- **`shutdown()` rejects pending tasks** (#25). Running and queued tasks reject with `code: 'ERR_TASKLETS_TERMINATED'`; before, their promises stayed pending forever. Handle these rejections, because an unhandled one terminates the process under Node's default settings.
- **Pools spawn workers at creation** (#26). `new Tasklets()` starts `minWorkers` (default 1) workers right away. Pass `prewarm: false` or `minWorkers: 0` to keep a pool lazy. The default singleton is still lazy.
- **Idle pools no longer keep the process alive** (#26). Idle workers are `unref()`'d, so a script exits once its tasks finish without calling `shutdown()`.

### Fixed

- **Container-aware sizing** (#23). Memory limits now come from cgroups (`process.constrainedMemory()`, `process.availableMemory()`) and the CPU count from `os.availableParallelism()`, so a pool inside a container sizes itself to the container's limits rather than the host's.
- **Dev dependencies** (#22): resolved `npm audit` vulnerabilities.

## 3.0.0

Complete rewrite on a Node 22+ baseline: O(1) idle-worker dispatch, a ring-buffer task queue, a function string cache and ring-buffer metrics. See #13.
