const path = require('path');
const { Worker } = require('worker_threads');
const Tasklets = require('../../lib/index');

const spin = () => { while (true) { } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const dummyModulePath = path.join(__dirname, 'dummy-module.cjs').replace(/\\/g, '/');

// Messages the pool sent to its workers, split into coalesced chunks and single tasks
function spyOnMessages() {
    const spy = jest.spyOn(Worker.prototype, 'postMessage');
    return {
        chunks: () => spy.mock.calls.map(c => c[0]).filter(m => m && m.batch).map(m => m.batch),
        singles: () => spy.mock.calls.map(c => c[0]).filter(m => m && m.task !== undefined)
    };
}

describe('Coalescing (runAll/batch { coalesce })', () => {
    let tasklets;

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
        jest.restoreAllMocks();
    });

    describe('wire protocol', () => {
        test('sends up to N tasks per message and each function source once per chunk', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const messages = spyOnMessages();
            const add = (x) => x + 1;

            const results = await tasklets.runAll(
                Array.from({ length: 100 }, (_, i) => ({ task: add, args: [i] })),
                { coalesce: 50 }
            );

            expect(results).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
            const chunks = messages.chunks();
            expect(chunks).toHaveLength(2);
            for (const chunk of chunks) {
                expect(chunk.items).toHaveLength(50);
                expect(chunk.fns).toEqual([add.toString()]);
            }
            expect(messages.singles()).toHaveLength(0);
        });

        test('deduplicates distinct functions within a chunk', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const messages = spyOnMessages();
            const double = (x) => x * 2;
            const square = (x) => x * x;

            const results = await tasklets.runAll([
                { task: double, args: [3] },
                { task: square, args: [3] },
                { task: double, args: [4] },
                { task: square, args: [4] }
            ], { coalesce: 4 });

            expect(results).toEqual([6, 9, 8, 16]);
            const [chunk] = messages.chunks();
            expect(chunk.fns).toHaveLength(2);
            expect(chunk.items.map(item => item[0])).toEqual([0, 1, 0, 1]);
        });

        test('coalesce: true splits the work so every worker gets chunks', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            jest.spyOn(tasklets.adaptiveManager, 'getEffectiveMax').mockReturnValue(2);
            const messages = spyOnMessages();

            const results = await tasklets.runAll(Array.from({ length: 80 }, (_, i) => ({ task: (x) => x, args: [i] })), { coalesce: true });

            expect(results).toEqual(Array.from({ length: 80 }, (_, i) => i));
            // 80 tasks / (2 workers * 4 chunks per worker) = 10 per message
            expect(messages.chunks().map(c => c.items.length)).toEqual(new Array(8).fill(10));
        });

        test('coalesce: true caps the automatic chunk size', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            jest.spyOn(tasklets.adaptiveManager, 'getEffectiveMax').mockReturnValue(1);
            const messages = spyOnMessages();

            const results = await tasklets.runAll(Array.from({ length: 2000 }, (_, i) => ({ task: (x) => x, args: [i] })), { coalesce: true });

            expect(results).toHaveLength(2000);
            expect(results[1999]).toBe(1999);
            expect(Math.max(...messages.chunks().map(c => c.items.length))).toBe(256);
        });

        test('rejects an invalid coalesce option', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            for (const coalesce of [0, -1, 1.5, '4', null]) {
                await expect(tasklets.runAll([() => 1], { coalesce })).rejects.toThrow('coalesce must be a boolean or a positive integer');
                await expect(tasklets.batch([() => 1], { coalesce })).rejects.toThrow('coalesce must be a boolean or a positive integer');
            }
        });
    });

    describe('results and errors', () => {
        test('matches the non-coalesced results, in order, with per-task errors', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const tasks = [
                () => 'plain',
                { task: (a, b) => a + b, args: [2, 3] },
                { task: (x) => { throw new Error(`boom ${x}`); }, args: [7] },
                () => 10n,
                () => Symbol('nope'),
                { task: (ms) => new Promise(r => setTimeout(() => r('async'), ms)), args: [20] },
                { task: `MODULE:${dummyModulePath}`, args: [10, 20] },
                () => ({ nested: [1, { ok: true }] })
            ];

            const plain = await tasklets.runAll(tasks);
            const coalesced = await tasklets.runAll(tasks, { coalesce: 3 });

            expect(coalesced).toHaveLength(tasks.length);
            for (let i = 0; i < tasks.length; i++) {
                if (plain[i] instanceof Error) {
                    expect(coalesced[i]).toBeInstanceOf(Error);
                    expect(coalesced[i].message).toBe(plain[i].message);
                } else {
                    expect(coalesced[i]).toEqual(plain[i]);
                }
            }
            expect(coalesced[2].message).toBe('boom 7');
            expect(coalesced[3].message).toMatch(/Serialization of bigint/);
            expect(coalesced[4].message).toMatch(/Serialization of symbol/);
            expect(coalesced[6]).toBe(30);
        });

        test('a result that cannot be cloned fails only its own task', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const results = await tasklets.runAll([() => 1, () => ({ fn() { } }), () => 3], { coalesce: 3 });

            expect(results[0]).toBe(1);
            expect(results[1]).toBeInstanceOf(Error);
            expect(results[1].message).toMatch(/Serialization error/);
            expect(results[2]).toBe(3);
        });

        test('an argument that cannot be cloned fails only its own task', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const results = await tasklets.runAll([
                { task: (x) => x, args: [1] },
                { task: (x) => x, args: [{ fn() { } }] },
                { task: (x) => x, args: [3] }
            ], { coalesce: 3 });

            expect(results[0]).toBe(1);
            expect(results[1]).toMatchObject({ name: 'DataCloneError' });
            expect(results[2]).toBe(3);
            await expect(tasklets.run(() => 'still alive')).resolves.toBe('still alive');
        });

        test('respects allowedModules for MODULE: tasks', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, allowedModules: ['/some/other/module.js'] });
            const results = await tasklets.runAll([
                { task: `MODULE:${dummyModulePath}`, args: [1, 2] },
                () => 'allowed'
            ], { coalesce: 2 });

            expect(results[0]).toBeInstanceOf(Error);
            expect(results[0].message).toMatch(/Module loading denied/);
            expect(results[1]).toBe('allowed');
        });

        test('invalid entries are reported per task, as without coalescing', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const results = await tasklets.runAll([
                () => 1,
                { task: (x) => x, args: 'nope' },
                { task: (x) => x, args: [() => { }] },
                42
            ], { coalesce: true });

            expect(results[0]).toBe(1);
            expect(results[1].message).toBe('args must be an array');
            expect(results[2].message).toMatch(/Argument at index 0 is a function/);
            expect(results[3].message).toBe('Task must be a function or a string');
        });

        test('reuses compiled functions correctly across many distinct sources', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            // More distinct sources than the worker's compiled-function cache holds
            const tasks = Array.from({ length: 300 }, (_, i) => new Function(`return () => ${i}`)());
            const expected = tasks.map((_, i) => i);

            await expect(tasklets.runAll(tasks, { coalesce: 50 })).resolves.toEqual(expected);
            await expect(tasklets.runAll(tasks, { coalesce: 50 })).resolves.toEqual(expected);
            await expect(tasklets.runAll(tasks.slice(0, 10))).resolves.toEqual(expected.slice(0, 10));
        });
    });

    describe('timeout, signal and shutdown', () => {
        test('a task with its own timeout or signal is dispatched on its own and honored', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const messages = spyOnMessages();
            const controller = new AbortController();

            const promise = tasklets.runAll([
                { task: spin, timeout: 200 },
                { task: spin, signal: controller.signal },
                () => 'coalesced'
            ], { coalesce: true });
            await sleep(100);
            controller.abort();
            const results = await promise;

            expect(results[0]).toMatchObject({ name: 'TimeoutError', code: 'ERR_TASK_TIMEOUT' });
            expect(results[1]).toMatchObject({ name: 'AbortError' });
            expect(results[2]).toBe('coalesced');
            expect(messages.singles()).toHaveLength(2);
            expect(messages.chunks()).toHaveLength(1);
        });

        test('the global timeout applies to a whole chunk', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, timeout: 200 });
            const results = await tasklets.runAll([() => 1, spin, () => 3], { coalesce: 3 });

            for (const r of results) expect(r).toMatchObject({ code: 'ERR_TASK_TIMEOUT' });
            await expect(tasklets.run(() => 'still alive')).resolves.toBe('still alive');
        });

        test('aborting the signal rejects every task of running and queued chunks', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const controller = new AbortController();
            const promise = tasklets.runAll([spin, () => 2, () => 3, () => 4], { coalesce: 2, signal: controller.signal });

            await sleep(100);
            controller.abort();
            const results = await promise;

            for (const r of results) expect(r).toMatchObject({ name: 'AbortError' });
            expect(tasklets.getStats().activeTasks).toBe(0);
            expect(tasklets.getStats().queuedTasks).toBe(0);
            await expect(tasklets.run(() => 'still alive')).resolves.toBe('still alive');
        });

        test('an already aborted signal rejects every task with its reason', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const reason = new Error('cancelled before start');
            const results = await tasklets.runAll([() => 1, () => 2], { coalesce: true, signal: AbortSignal.abort(reason) });

            expect(results).toEqual([reason, reason]);
        });

        test('shutdown rejects the tasks of pending chunks', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const promise = tasklets.runAll([spin, () => 2, () => 3], { coalesce: 2 });

            await sleep(100);
            await tasklets.shutdown();
            const results = await promise;

            for (const r of results) expect(r).toMatchObject({ code: 'ERR_TASKLETS_TERMINATED' });
        });
    });

    describe('batch', () => {
        test('returns the same shape and one onProgress call per task', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const tasks = [
                { name: 'first', task: (x) => x * 2, args: [21] },
                { task: () => { throw new Error('failed'); } },
                (function named() { return 'fn'; }),
                { name: 'last', task: () => 'ok' }
            ];
            const progress = [];

            const results = await tasklets.batch(tasks, { coalesce: 2, onProgress: p => progress.push(p) });

            expect(results).toEqual([
                { name: 'first', result: 42, success: true },
                { name: 'task-1', success: false, error: 'failed' },
                { name: 'named', result: 'fn', success: true },
                { name: 'last', result: 'ok', success: true }
            ]);
            expect(results).toEqual(await tasklets.batch(tasks));
            expect(progress.map(p => p.completed)).toEqual([1, 2, 3, 4]);
            expect(progress[3]).toEqual({ completed: 4, total: 4, percentage: 100 });
        });
    });

    describe('metrics', () => {
        test('counts every coalesced task', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            await tasklets.runAll(Array.from({ length: 30 }, (_, i) => ({ task: (x) => x, args: [i] })), { coalesce: 10 });

            const stats = tasklets.getStats();
            expect(stats.totalTasks).toBe(30);
            expect(stats.processedTasks).toBe(30);
        });
    });
});

describe('coalescing combined with priority and transfer', () => {
    let tasklets;

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
    });

    test('chunks are queued with the call default priority', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, minWorkers: 1 });
        const blocker = tasklets.run(() => new Promise(r => setTimeout(r, 150)));
        const tasks = Array.from({ length: 8 }, (_, i) => ({ task: (x) => x, args: [i] }));
        const pending = tasklets.runAll(tasks, { coalesce: 4, priority: 'low' });
        expect(tasklets.getStats().queuedByPriority).toEqual({ high: 0, normal: 0, low: 2 });
        await blocker;
        await expect(pending).resolves.toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    test('tasks with their own priority or transfer are dispatched individually', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, minWorkers: 1 });
        const blocker = tasklets.run(() => new Promise(r => setTimeout(r, 150)));
        const buf = new Uint8Array(16);
        const pending = tasklets.runAll([
            { task: (x) => x, args: [1] },
            { task: (x) => x, args: [2] },
            { task: (x) => x * 10, args: [3], priority: 'high' },
            { task: (b) => b.byteLength, args: [buf], transfer: [buf] }
        ], { coalesce: 2 });
        // one chunk (normal) + the high task + the transfer task (normal)
        expect(tasklets.getStats().queuedByPriority).toEqual({ high: 1, normal: 2, low: 0 });
        await blocker;
        await expect(pending).resolves.toEqual([1, 2, 30, 16]);
        expect(buf.byteLength).toBe(0); // transferred, not copied
    });

    test('coalesced items can return results with transfer()', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
        const tasks = Array.from({ length: 6 }, (_, i) => ({
            task: (n) => { const out = new Float64Array(n); out.fill(n); return transfer(out, [out]); },
            args: [i + 1]
        }));
        const results = await tasklets.runAll(tasks, { coalesce: 3 });
        expect(results.map(r => r.length)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(results[5][0]).toBe(6);
    });

    test('items dispatched individually still receive the call default signal', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
        const controller = new AbortController();
        const spin = () => { while (true) { } };
        const pending = tasklets.runAll([
            spin,
            { task: spin, timeout: 60000 } // own timeout -> individual path, signal comes from the defaults
        ], { coalesce: true, signal: controller.signal });
        setTimeout(() => controller.abort(), 100);
        const results = await pending;
        results.forEach(r => expect(r).toMatchObject({ name: 'AbortError' }));
    });

    test('an invalid default priority reports the same error as without coalescing', async () => {
        tasklets = new Tasklets({ logging: 'none' });
        const [withCoalesce] = await tasklets.runAll([() => 1], { coalesce: true, priority: 'urgent' });
        const [without] = await tasklets.runAll([() => 1], { priority: 'urgent' });
        expect(withCoalesce.message).toBe(without.message);
        expect(withCoalesce.message).toMatch("priority must be 'high', 'normal' or 'low'");
    });
});
