/**
 * Coalescing benchmark: throughput of many sub-millisecond tasks with and
 * without `coalesce`, plus a large-task case to check for regressions.
 *
 *   node benches/coalesce.js [taskCount] [workers]
 *
 * Defaults: 50,000 trivial tasks, os.availableParallelism() workers.
 */

const os = require('os');
const Tasklets = require('../lib/index');

const TASKS = parseInt(process.argv[2], 10) || 50000;
const WORKERS = parseInt(process.argv[3], 10) || os.availableParallelism();
const LARGE_TASKS = WORKERS * 8;
const RUNS = 5;

const trivial = (x) => x + 1;
const large = (n) => {
    function fib(x) { return x < 2 ? x : fib(x - 1) + fib(x - 2); }
    return fib(n);
};

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

async function measure(pool, tasks, options) {
    const times = [];
    for (let i = 0; i < RUNS; i++) {
        const start = process.hrtime.bigint();
        const results = await pool.runAll(tasks, options);
        times.push(Number(process.hrtime.bigint() - start) / 1e6);
        if (results.length !== tasks.length || results.some(r => r instanceof Error)) {
            throw new Error('benchmark run produced errors');
        }
    }
    return median(times);
}

function report(label, count, ms) {
    const opsPerSec = Math.round(count / ms * 1000).toLocaleString('en-US');
    console.log(`${label.padEnd(34)} ${ms.toFixed(1).padStart(9)} ms ${opsPerSec.padStart(12)} tasks/s`);
}

// Cost of compiling the task source with new Function(), which the worker
// would otherwise pay on every message.
function compileCost() {
    const src = trivial.toString();
    const n = 50000;
    const start = process.hrtime.bigint();
    for (let i = 0; i < n; i++) new Function(`return (${src})`)()(i);
    return Number(process.hrtime.bigint() - start) / 1e3 / n;
}

async function main() {
    console.log(`Node ${process.version}, ${WORKERS} workers, median of ${RUNS} runs`);
    console.log(`new Function() compile: ~${compileCost().toFixed(2)} us per task\n`);

    const pool = new Tasklets({ maxWorkers: WORKERS, minWorkers: WORKERS, logging: 'none' });
    try {
        const trivialTasks = Array.from({ length: TASKS }, (_, i) => ({ task: trivial, args: [i] }));
        const largeTasks = Array.from({ length: LARGE_TASKS }, () => ({ task: large, args: [27] }));

        // Warm up: spawn every worker and let V8 settle
        await pool.runAll(trivialTasks.slice(0, 5000));

        console.log(`${TASKS.toLocaleString('en-US')} trivial tasks (x) => x + 1`);
        report('runAll (no coalescing)', TASKS, await measure(pool, trivialTasks));
        report('runAll coalesce: true', TASKS, await measure(pool, trivialTasks, { coalesce: true }));
        for (const size of [16, 64, 256, 1024]) {
            report(`runAll coalesce: ${size}`, TASKS, await measure(pool, trivialTasks, { coalesce: size }));
        }

        console.log(`\n${LARGE_TASKS} large tasks fib(27)`);
        report('runAll (no coalescing)', LARGE_TASKS, await measure(pool, largeTasks));
        report('runAll coalesce: true', LARGE_TASKS, await measure(pool, largeTasks, { coalesce: true }));
    } finally {
        await pool.shutdown();
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
