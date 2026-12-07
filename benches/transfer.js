/**
 * Copy vs. zero-copy transfer of large payloads.
 *
 * Each mode runs in its own child process so that peak RSS (maxRSS) is
 * measured independently. Every iteration sends a fresh payload to a worker,
 * which touches it and sends it back (round trip).
 *
 *   node benches/transfer.js [sizeMB] [iterations]
 */
const { execFileSync } = require('child_process');

const SIZE_MB = Number(process.argv[2]) || 64;
const ITERATIONS = Number(process.argv[3]) || 10;
const MODES = ['copy', 'transfer'];

async function runMode(mode) {
    const Tasklets = require('../lib/index');
    const pool = new Tasklets({ maxWorkers: 1, logging: 'none' });
    const size = SIZE_MB * 1024 * 1024;

    const copyTask = (bytes) => { bytes[0]++; return bytes; };
    const transferTask = (bytes) => { bytes[0]++; return transfer(bytes, [bytes]); };

    // Warm up the worker so thread startup is not measured
    await pool.run(() => 0);

    let total = 0n;
    for (let i = 0; i < ITERATIONS; i++) {
        const payload = new Uint8Array(size).fill(7); // commit the pages before timing
        payload[0] = 0;
        const start = process.hrtime.bigint();
        const result = mode === 'transfer'
            ? await pool.run({ task: transferTask, args: [payload], transfer: [payload] })
            : await pool.run({ task: copyTask, args: [payload] });
        total += process.hrtime.bigint() - start;
        if (result.length !== size || result[0] !== 1) throw new Error('unexpected result');
    }

    await pool.shutdown();
    const avgMs = Number(total / BigInt(ITERATIONS)) / 1e6;
    const peakRssMB = process.resourceUsage().maxRSS / 1024;
    process.stdout.write(JSON.stringify({ mode, avgMs, peakRssMB }));
}

function main() {
    console.log(`Round trip of a ${SIZE_MB} MB Uint8Array, ${ITERATIONS} iterations, 1 worker (Node ${process.version})\n`);
    const rows = MODES.map(mode => JSON.parse(
        execFileSync(process.execPath, [__filename, String(SIZE_MB), String(ITERATIONS), mode], { encoding: 'utf8' })
    ));

    console.log('mode      avg/round trip   peak RSS');
    for (const r of rows) {
        console.log(`${r.mode.padEnd(9)} ${r.avgMs.toFixed(2).padStart(10)} ms   ${r.peakRssMB.toFixed(0).padStart(6)} MB`);
    }
    const [copy, transfer] = rows;
    console.log(`\ntransfer is ${(copy.avgMs / transfer.avgMs).toFixed(1)}x faster and peaks ` +
        `${(copy.peakRssMB - transfer.peakRssMB).toFixed(0)} MB lower`);
}

const mode = process.argv[4];
if (MODES.includes(mode)) {
    runMode(mode).catch(err => { console.error(err); process.exit(1); });
} else {
    main();
}
