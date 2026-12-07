const { spawnSync } = require('child_process');
const path = require('path');
const Tasklets = require('../../lib/index');

const LIB = path.join(__dirname, '../../lib/index');

// Child processes report a healthy machine too, so the adaptive memory cap
// of a loaded CI runner cannot change how many workers they get.
const HEALTHY_MEMORY = 'process.constrainedMemory = () => 0; process.availableMemory = () => require("os").totalmem() / 2;';

function runScript(code) {
    return spawnSync(process.execPath, ['-e', HEALTHY_MEMORY + code], { encoding: 'utf8', timeout: 15000 });
}

describe('Pre-warmed workers (minWorkers)', () => {
    let tasklets;

    // Pool sizing depends on free memory (the adaptive cap drops to 70% of
    // maxWorkers below 15% free, which CI runners often hit). Simulate a
    // healthy machine so these tests are deterministic.
    beforeEach(() => {
        const os = require('os');
        jest.spyOn(os, 'totalmem').mockReturnValue(16 * 1024 ** 3);
        jest.spyOn(process, 'constrainedMemory').mockReturnValue(0);
        jest.spyOn(process, 'availableMemory').mockReturnValue(8 * 1024 ** 3);
    });

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
        jest.restoreAllMocks();
    });

    test('constructor spawns minWorkers workers eagerly', () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 3, maxWorkers: 4 });
        const stats = tasklets.getStats();
        expect(stats.totalWorkers).toBe(3);
        expect(stats.idleWorkers).toBe(3);
        expect(stats.config.prewarm).toBe(true);
    });

    test('first run() uses a pre-warmed worker instead of spawning', async () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 2, maxWorkers: 4 });
        const warm = new Set(tasklets.workerPool.map(w => w.worker));
        await expect(tasklets.run(() => 'hello')).resolves.toBe('hello');
        expect(tasklets.getStats().totalWorkers).toBe(2);
        tasklets.workerPool.forEach(w => expect(warm.has(w.worker)).toBe(true));
    });

    test('minWorkers: 0 keeps the pool fully lazy', async () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 0 });
        expect(tasklets.getStats().totalWorkers).toBe(0);
        expect(tasklets.getStats().config.minWorkers).toBe(0);
        await expect(tasklets.run(() => 1)).resolves.toBe(1);
        expect(tasklets.getStats().totalWorkers).toBe(1);
    });

    test('prewarm: false keeps the pool lazy', () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 2, prewarm: false });
        expect(tasklets.getStats().totalWorkers).toBe(0);
    });

    test('pre-warm never exceeds maxWorkers', () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 8, maxWorkers: 2 });
        expect(tasklets.getStats().totalWorkers).toBe(2);
    });

    test('pre-warm respects memory limits', () => {
        process.availableMemory.mockReturnValue(1024 ** 3); // ~94% used
        tasklets = new Tasklets({ logging: 'none', minWorkers: 2, maxMemory: 80 });
        expect(tasklets.getStats().totalWorkers).toBe(0);
    });

    test('replenishment respects the adaptive memory cap', async () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 2, maxWorkers: 2, timeout: 100 });
        await expect(tasklets.run(() => { while (true) { } })).rejects.toMatchObject({ code: 'ERR_TASK_TIMEOUT' });
        process.availableMemory.mockReturnValue(1024 ** 3); // ~6% free -> cap = floor(2 * 0.7) = 1
        tasklets._maintenance();
        expect(tasklets.getStats().totalWorkers).toBe(1);
    });

    test('warmup() resolves once workers are running', async () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 1, maxWorkers: 4 });
        await expect(tasklets.warmup(3)).resolves.toBe(3);
        expect(tasklets.workerPool.every(w => w.online)).toBe(true);
        await expect(tasklets.warmup(-1)).rejects.toThrow('non-negative integer');
    });

    test('configure() raising minWorkers warms the extra workers', () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 1, maxWorkers: 4 });
        tasklets.configure({ minWorkers: 3 });
        expect(tasklets.getStats().totalWorkers).toBe(3);
    });

    test('maintenance replenishes workers lost to a timeout', async () => {
        tasklets = new Tasklets({ logging: 'none', minWorkers: 2, maxWorkers: 2, timeout: 100 });
        await expect(tasklets.run(() => { while (true) { } })).rejects.toMatchObject({ code: 'ERR_TASK_TIMEOUT' });
        expect(tasklets.getStats().totalWorkers).toBe(1);
        tasklets._maintenance();
        expect(tasklets.getStats().totalWorkers).toBe(2);
    });

    describe('process lifetime', () => {
        test('the default singleton does not spawn threads on require', () => {
            const r = runScript(`const T = require(${JSON.stringify(LIB)}); console.log(T.getStats().totalWorkers);`);
            expect(r.status).toBe(0);
            expect(r.stdout.trim()).toBe('0');
        });

        test('a script exits on its own without calling shutdown()', () => {
            const r = runScript(`
                const T = require(${JSON.stringify(LIB)});
                const pool = new T({ minWorkers: 2 });
                Promise.all([T.run(() => 1), pool.run(() => 2)]).then(r => console.log(r.join(',')));
            `);
            expect(r.error).toBeUndefined(); // no timeout
            expect(r.status).toBe(0);
            expect(r.stdout.trim()).toBe('1,2');
        });

        test('a running task keeps the process alive until it finishes', () => {
            const r = runScript(`
                const T = require(${JSON.stringify(LIB)});
                // Dispatch to a pre-warmed (idle, unref'd) worker: it must be ref'd while busy
                const pool = new T({ minWorkers: 1, maxWorkers: 1 });
                pool.run(() => new Promise(res => setTimeout(() => res('late'), 300))).then(console.log);
            `);
            expect(r.status).toBe(0);
            expect(r.stdout.trim()).toBe('late');
        });

        test('top-level warmup() is awaited before the process exits', () => {
            const r = runScript(`
                const T = require(${JSON.stringify(LIB)});
                new T({ minWorkers: 0 }).warmup(2).then(n => console.log('ready', n));
            `);
            expect(r.status).toBe(0);
            expect(r.stdout.trim()).toBe('ready 2');
        });
    });
});
