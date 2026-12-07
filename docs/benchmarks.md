# Benchmarks

This page documents how to measure the performance of Tasklets and points to real-world benchmark comparisons.

---

## Included Benchmarks

The `benches/` directory contains ready-to-run benchmark scripts.

| Script | What It Measures |
|--------|-----------------|
| `benches/overhead.js` | Per-task overhead: native JS vs. `tasklets.run()` for a small Fibonacci computation |
| `benches/crypto-hash.js` | Throughput for a CPU-bound hashing workload: blocking main thread vs. offloading to a worker |
| `benches/optimization-benchmark.js` | End-to-end throughput when dispatching 1,000 tasks via `runAll()` |
| `benches/scaling-test.js` | Worker-pool scaling behaviour: burst spawning and idle-timeout scale-down |
| `benches/sync-io-comparison.js` | Sync I/O offloading: `fs.readFileSync` on the main thread vs. offloaded to a worker via the `MODULE:` prefix |
| `benches/transfer.js` | Round trip of a large payload (64 MB by default): structured-clone copy vs. zero-copy `transfer`, time and peak RSS |
| `benches/coalesce.js` | Throughput of 50,000 trivial tasks via `runAll()` with and without `coalesce` (several chunk sizes), plus a large-task case |

### Running the benchmarks

```bash
# Install dev dependencies first (benchmark package is used by crypto-hash and overhead)
npm install

# Overhead: native execution vs. a single tasklets.run()
node benches/overhead.js

# Throughput for a CPU-bound hash workload
node benches/crypto-hash.js

# Pool scaling and throughput for 1,000 tasks
node benches/optimization-benchmark.js

# Worker-pool scaling behaviour (takes ~8 s)
node benches/scaling-test.js

# Sync I/O: main thread vs. offloaded via Tasklets
node benches/sync-io-comparison.js

# Small-task throughput with coalescing: [taskCount] [workers]
node benches/coalesce.js
node benches/coalesce.js 50000 4
```

---

## Real-World Comparison

For a side-by-side benchmark of a realistic Node.js application — comparing the **blocking (sync) approach**, **raw Worker Threads**, and **Tasklets** — see these two companion repositories maintained by the project author:

| Repository | Description |
|---|---|
| [ErickWendel/parallelizing-nodejs-ops](https://github.com/ErickWendel/parallelizing-nodejs-ops) | Reference implementation — blocking libuv operations |
| [wendelmax/parallelizing-nodejs-ops](https://github.com/wendelmax/parallelizing-nodejs-ops) | Optimized version using Tasklets |

Clone both repositories and follow their README instructions to run the benchmarks on your own hardware.

---

## Understanding the Numbers

### When Tasklets is faster

Tasklets shines when tasks are **CPU-bound** and take longer than the thread-dispatch overhead (~1–3 ms per task):

- Cryptographic hashing / encoding
- Image / video processing
- Large data-set transformations
- Parsing (JSON, CSV, XML) of large payloads

### When Tasklets adds overhead

For **very short** operations (< 1 ms of actual work), the cost of serializing arguments, spawning or waking a worker, and deserializing the result can exceed the savings. In those cases, run the operation directly on the main thread, or pass `{ coalesce: true }` to `runAll()`/`batch()` so many tasks share one worker message.

On a 14-thread Linux machine (Node 24), `benches/coalesce.js` ran 50,000 `(x) => x + 1` tasks at about 200,000 tasks/s without coalescing and about 1.4–1.8 million tasks/s with it. Without coalescing the main thread is the bottleneck (a few microseconds of messaging and promise work per task), so throughput barely depends on the worker count. Large tasks (`fib(27)`) ran at the same speed either way. Numbers vary by machine; run the script on yours.

### I/O-bound tasks

Tasklets can also help I/O-bound workloads by preventing slow synchronous I/O (`fs.readFileSync`, synchronous database drivers) from blocking the event loop. Use the `MODULE:` prefix to load the appropriate driver inside the worker. See the [Configuration Guide](configuration.md#using-module-prefix) for details.
