/**
 * @file 04-worker-context.js
 * @description Demonstrates worker contexts: expensive state built once per
 * worker and reused across many tasks, instead of being rebuilt by every task.
 */
const Tasklets = require('../../../lib/index');

// Expensive init: a prime sieve up to `limit` (stands in for loading an ML
// model, parsing a large config, opening a connection...). Like any task, it
// must be self-contained. Use 'MODULE:/abs/path' to require() dependencies.
function buildSieve(limit) {
    const composite = new Uint8Array(limit + 1);
    composite[0] = composite[1] = 1;
    for (let i = 2; i * i <= limit; i++) {
        if (!composite[i]) {
            for (let j = i * i; j <= limit; j += i) composite[j] = 1;
        }
    }
    return { composite, limit };
}

async function runWorkerContextExample() {
    console.log('--- Tasklets Worker Context Example ---\n');

    const pool = new Tasklets({ maxWorkers: 4, logging: 'none' });
    const LIMIT = 10_000_000;
    const TASKS = 40;
    const queries = Array.from({ length: TASKS }, (_, i) => [i * 100_000, i * 100_000 + 100_000]);

    // Start the workers first, so thread startup does not skew the comparison
    await Promise.all(Array.from({ length: 4 }, () => pool.run(() => null)));

    // 1. Without a context: every task rebuilds the sieve
    console.log(`1. ${TASKS} tasks, each rebuilding the table...`);
    let start = Date.now();
    const withoutContext = await Promise.all(queries.map(([from, to]) => pool.run((limit, from, to) => {
        const composite = new Uint8Array(limit + 1);
        composite[0] = composite[1] = 1;
        for (let i = 2; i * i <= limit; i++) {
            if (!composite[i]) {
                for (let j = i * i; j <= limit; j += i) composite[j] = 1;
            }
        }
        let count = 0;
        for (let n = from; n < to; n++) if (!composite[n]) count++;
        return count;
    }, LIMIT, from, to)));
    const withoutMs = Date.now() - start;
    console.log(`   done in ${withoutMs}ms`);

    // 2. With a context: each worker builds the sieve once, on its first task.
    //    createContext() resolves after the first worker initialized it, so
    //    init errors surface here.
    console.log(`\n2. ${TASKS} tasks sharing a worker context...`);
    start = Date.now();
    const primes = await pool.createContext({
        init: buildSieve,
        args: [LIMIT],
        dispose: (env) => { env.composite = null; } // optional cleanup on close()
    });
    const withContext = await Promise.all(queries.map(([from, to]) => primes.run((env, from, to) => {
        let count = 0;
        for (let n = from; n < to; n++) if (!env.composite[n]) count++;
        return count;
    }, from, to)));
    const withMs = Date.now() - start;
    console.log(`   done in ${withMs}ms (includes init: up to one sieve per worker)`);

    const same = withContext.every((count, i) => count === withoutContext[i]);
    console.log(`\nResults match: ${same}`);
    console.log(`Primes below ${TASKS * 100_000}: ${withContext.reduce((a, b) => a + b, 0)}`);
    console.log(`Speedup: ${(withoutMs / Math.max(withMs, 1)).toFixed(1)}x`);

    // 3. Close the context (runs dispose in each worker), then the pool
    await primes.close();
    await pool.shutdown();
    console.log('\nContext closed and pool shut down.');
}

runWorkerContextExample().catch(err => {
    console.error(err);
    process.exit(1);
});
