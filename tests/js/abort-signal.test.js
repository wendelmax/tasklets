const { getEventListeners } = require('events');
const Tasklets = require('../../lib/index');

const spin = () => { while (true) { } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

describe('AbortSignal and per-task timeout', () => {
    let tasklets;

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
        jest.restoreAllMocks();
    });

    describe('run({ task, args, signal, timeout })', () => {
        beforeEach(() => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
        });

        test('runs a task given in options form', async () => {
            await expect(tasklets.run({ task: (a, b) => a + b, args: [2, 3] })).resolves.toBe(5);
            await expect(tasklets.run({ task: () => 'no args' })).resolves.toBe('no args');
        });

        test('validates options', async () => {
            await expect(tasklets.run({ task: (x) => x, args: 'nope' })).rejects.toThrow('args must be an array');
            await expect(tasklets.run({ task: () => 1, signal: {} })).rejects.toThrow('signal must be an AbortSignal');
            await expect(tasklets.run({ task: () => 1, timeout: -1 })).rejects.toThrow('timeout must be');
            await expect(tasklets.run({ task: () => 1, timeout: Infinity })).rejects.toThrow('timeout must be');
            await expect(tasklets.run({})).rejects.toThrow('Task must be a function or a string');
            await expect(tasklets.run({ task: (x) => x, args: [() => { }] })).rejects.toThrow('Argument at index 0 is a function');
        });

        test('rejects immediately with the reason of an already aborted signal', async () => {
            const reason = new Error('cancelled before start');
            await expect(tasklets.run({ task: () => 1, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
            expect(tasklets.getStats().totalTasks).toBe(0); // never dispatched
        });
    });

    describe('aborting', () => {
        test('aborts a running CPU-bound task and the pool keeps working', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const controller = new AbortController();
            const promise = tasklets.run({ task: spin, signal: controller.signal });

            await sleep(100);
            controller.abort();

            await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
            expect(tasklets.getStats().activeTasks).toBe(0);
            await expect(tasklets.run(() => 'still alive')).resolves.toBe('still alive');
        });

        test('propagates a custom abort reason', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const controller = new AbortController();
            const promise = tasklets.run({ task: spin, signal: controller.signal });
            const reason = new Error('user cancelled');
            setTimeout(() => controller.abort(reason), 50);
            await expect(promise).rejects.toBe(reason);
        });

        test('removes an aborted task from the queue without touching the running one', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const first = tasklets.run(() => new Promise(r => setTimeout(() => r('first'), 300)));
            const controller = new AbortController();
            const queued = tasklets.run({ task: () => 'queued', signal: controller.signal });

            expect(tasklets.getStats().queuedTasks).toBe(1);
            controller.abort();

            await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
            expect(tasklets.getStats().queuedTasks).toBe(0);
            await expect(first).resolves.toBe('first');
        });

        test('does not log a crash when a worker is terminated on purpose', async () => {
            tasklets = new Tasklets({ logging: 'error', maxWorkers: 1 });
            const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => { });
            const controller = new AbortController();
            const promise = tasklets.run({ task: spin, signal: controller.signal });
            setTimeout(() => controller.abort(), 50);
            await expect(promise).rejects.toBeDefined();
            await sleep(100); // let the 'exit' event fire
            expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('[tasklets:error]'), expect.stringContaining('exited'));
        });

        test('does not leak listeners on a long-lived signal', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const controller = new AbortController();
            const tasks = Array.from({ length: 20 }, (_, i) => tasklets.run({ task: (x) => x * 2, args: [i], signal: controller.signal }));
            await Promise.all(tasks);
            expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        });

        test('works with AbortSignal.timeout()', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            await expect(tasklets.run({ task: spin, signal: AbortSignal.timeout(100) }))
                .rejects.toMatchObject({ name: 'TimeoutError' });
        });
    });

    describe('timeout', () => {
        test('fires precisely instead of waiting for the maintenance tick', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, timeout: 150 });
            const start = Date.now();
            await expect(tasklets.run(spin)).rejects.toMatchObject({
                message: 'Task timed out after 150ms',
                name: 'TimeoutError',
                code: 'ERR_TASK_TIMEOUT'
            });
            // The old implementation polled every 2s
            expect(Date.now() - start).toBeLessThan(1000);
            await expect(tasklets.run(() => 'recovered')).resolves.toBe('recovered');
        });

        test('per-task timeout overrides the global one', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, timeout: 100 });
            const slow = () => new Promise(r => setTimeout(() => r('slow ok'), 300));
            await expect(tasklets.run({ task: slow, timeout: 0 })).resolves.toBe('slow ok');
            await expect(tasklets.run({ task: slow, timeout: 1000 })).resolves.toBe('slow ok');
            await expect(tasklets.run(slow)).rejects.toThrow('Task timed out after 100ms');
        });

        test('does not count worker startup against the timeout', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, timeout: 200, prewarm: false });

            // Cold pool: the worker is spawned for this task, so no timer yet
            const cold = tasklets.run(() => 'cold');
            const [coldTask] = tasklets.activeTasks.values();
            expect(tasklets.workerPool[0].online).toBe(false);
            expect(coldTask.timer).toBeNull();

            await expect(cold).resolves.toBe('cold');
            expect(tasklets.workerPool[0].online).toBe(true);

            // Warm worker: the timer is armed immediately on dispatch
            const warm = tasklets.run(() => 'warm');
            const [warmTask] = tasklets.activeTasks.values();
            expect(warmTask.timer).not.toBeNull();
            await expect(warm).resolves.toBe('warm');
        });

        test('timeout still fires for a task dispatched to a starting worker', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, timeout: 100 });
            await expect(tasklets.run(spin)).rejects.toMatchObject({ code: 'ERR_TASK_TIMEOUT' });
        });

        test('measures execution time, not time spent in the queue', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, timeout: 400 });
            const task = () => new Promise(r => setTimeout(() => r('ok'), 250));
            // The second task waits ~250ms in the queue, then runs 250ms: 500ms total > 400ms
            await expect(Promise.all([tasklets.run(task), tasklets.run(task)])).resolves.toEqual(['ok', 'ok']);
        });
    });

    describe('runAll, batch and retry', () => {
        test('runAll applies a shared signal and per-task timeouts', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const controller = new AbortController();
            const pending = tasklets.runAll([spin, { task: spin }], { signal: controller.signal });
            setTimeout(() => controller.abort(), 50);
            const results = await pending;
            expect(results).toHaveLength(2);
            results.forEach(r => expect(r).toMatchObject({ name: 'AbortError' }));

            const [timedOut, ok] = await tasklets.runAll([{ task: spin, timeout: 100 }, { task: (x) => x, args: [7] }]);
            expect(timedOut).toMatchObject({ code: 'ERR_TASK_TIMEOUT' });
            expect(ok).toBe(7);
        });

        test('batch reports aborted tasks as failures', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const controller = new AbortController();
            const pending = tasklets.batch([
                { name: 'quick', task: () => 1 },
                { name: 'stuck', task: spin }
            ], { signal: controller.signal });
            setTimeout(() => controller.abort(), 150);
            const results = await pending;
            expect(results[0]).toMatchObject({ name: 'quick', success: true, result: 1 });
            expect(results[1]).toMatchObject({ name: 'stuck', success: false });
        });

        test('retry stops as soon as the signal aborts', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const controller = new AbortController();
            const runSpy = jest.spyOn(tasklets, 'run');
            const pending = tasklets.retry(() => { throw new Error('fail'); }, {
                attempts: 10, delay: 200, signal: controller.signal
            });
            setTimeout(() => controller.abort(), 100);
            await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
            expect(runSpy.mock.calls.length).toBeLessThan(3);
        });

        test('retry retries timed-out attempts', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const runSpy = jest.spyOn(tasklets, 'run');
            await expect(tasklets.retry(spin, { attempts: 2, timeout: 100 })).rejects.toMatchObject({ code: 'ERR_TASK_TIMEOUT' });
            expect(runSpy).toHaveBeenCalledTimes(2);
        });
    });
});

describe('shutdown with pending tasks', () => {
    const spin = () => { while (true) { } };

    test('rejects running and queued tasks instead of leaving them pending', async () => {
        const tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const running = tasklets.run(spin);
        const queued = tasklets.run(() => 'never runs');
        expect(tasklets.getStats().queuedTasks).toBe(1);

        // Handlers must be attached before shutdown, as the rejections happen during it
        const runningRejects = expect(running).rejects.toMatchObject({ code: 'ERR_TASKLETS_TERMINATED' });
        const queuedRejects = expect(queued).rejects.toThrow('Tasklets instance was shut down before the task completed');

        await tasklets.shutdown();

        await runningRejects;
        await queuedRejects;
        expect(tasklets.getStats().activeTasks).toBe(0);
        expect(tasklets.getStats().queuedTasks).toBe(0);
    });

    test('rejects pending batch/runAll tasks and releases signal listeners', async () => {
        const tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const controller = new AbortController();
        const all = tasklets.runAll([spin, () => 1, () => 2], { signal: controller.signal });
        const batch = tasklets.batch([{ name: 'b', task: () => 3 }], { signal: controller.signal });

        await tasklets.shutdown();

        const results = await all;
        results.forEach(r => expect(r).toMatchObject({ code: 'ERR_TASKLETS_TERMINATED' }));
        expect(await batch).toEqual([{ name: 'b', success: false, error: 'Tasklets instance was shut down before the task completed' }]);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    test('a task finishing during shutdown is not settled twice', async () => {
        const tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
        const quick = tasklets.run(() => 'done');
        await expect(quick).resolves.toBe('done');
        await expect(tasklets.shutdown()).resolves.toBeUndefined();
        await expect(tasklets.shutdown()).resolves.toBeUndefined();
        await expect(tasklets.run(() => 1)).rejects.toThrow('Tasklets instance is terminated');
    });
});
