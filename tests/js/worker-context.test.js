const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const Tasklets = require('../../lib/index');
const { TaskletsContext } = require('../../lib/index');

const fixture = (name) => path.join(__dirname, name).replace(/\\/g, '/');
const initModule = fixture('context-init-module.cjs');
const valueModule = fixture('context-value-module.cjs');
const disposeModule = fixture('context-dispose-module.cjs');

const spin = () => { while (true) { } };

// Each env gets a random id, so tasks can tell which env (and worker) served them
const countingInit = () => ({ id: Math.random(), calls: 0 });
const countCall = (env) => [env.id, ++env.calls];

// Pool size depends on free memory: mock plenty of it when it matters
function mockPlentyOfMemory() {
    jest.spyOn(os, 'totalmem').mockReturnValue(16 * 1024 ** 3);
    jest.spyOn(process, 'constrainedMemory').mockReturnValue(0);
    jest.spyOn(process, 'availableMemory').mockReturnValue(12 * 1024 ** 3);
}

describe('Worker contexts', () => {
    let tasklets;

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
        jest.restoreAllMocks();
    });

    describe('createContext()', () => {
        beforeEach(() => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        });

        test('resolves a context whose tasks receive the env first', async () => {
            const ctx = await tasklets.createContext((base) => ({ base }), 10);
            expect(ctx).toBeInstanceOf(TaskletsContext);
            expect(typeof ctx.id).toBe('number');
            expect(ctx.closed).toBe(false);

            await expect(ctx.run((env, a, b) => env.base + a + b, 1, 2)).resolves.toBe(13);
            await expect(ctx.run({ task: (env, a) => env.base * a, args: [3] })).resolves.toBe(30);
        });

        test('accepts the options form with init args', async () => {
            const ctx = await tasklets.createContext({ init: (a, b) => ({ sum: a + b }), args: [2, 3] });
            await expect(ctx.run((env) => env.sum)).resolves.toBe(5);
        });

        test('awaits an async init', async () => {
            const ctx = await tasklets.createContext(async () => {
                await new Promise(r => setTimeout(r, 20));
                return { ready: true };
            });
            await expect(ctx.run((env) => env.ready)).resolves.toBe(true);
        });

        test('initializes eagerly, so createContext rejects when init fails', async () => {
            const promise = tasklets.createContext(() => { throw new Error('boom'); });
            await expect(promise).rejects.toThrow('Context initialization failed: boom');
            await expect(promise).rejects.toMatchObject({ code: 'ERR_CONTEXT_INIT' });
            expect(tasklets.contexts.size).toBe(0);
            await expect(tasklets.run(() => 'pool still works')).resolves.toBe('pool still works');
        });

        test('validates its arguments', async () => {
            await expect(tasklets.createContext(123)).rejects.toThrow('Context init must be a function or a string');
            await expect(tasklets.createContext({ init: () => ({}), args: 'nope' })).rejects.toThrow('args must be an array');
            await expect(tasklets.createContext({ init: () => ({}), dispose: 42 })).rejects.toThrow('Context dispose must be a function or a string');
            await expect(tasklets.createContext(() => ({}), () => { })).rejects.toThrow('Argument at index 0 is a function');
            expect(tasklets.contexts.size).toBe(0);
        });

        test('rejects on a terminated pool', async () => {
            await tasklets.shutdown();
            await expect(tasklets.createContext(() => ({}))).rejects.toThrow('Tasklets instance is terminated');
        });
    });

    describe('per-worker state', () => {
        test('runs init once per worker and reuses the env across tasks', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(countingInit);

            const results = await Promise.all(Array.from({ length: 20 }, () => ctx.run(countCall)));

            const ids = new Set(results.map(([id]) => id));
            expect(ids.size).toBe(1);
            expect(results.map(([, calls]) => calls).sort((a, b) => a - b))
                .toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
        });

        test('sends the init source only to workers that do not have it yet', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const postMessage = jest.spyOn(Worker.prototype, 'postMessage');
            const ctx = await tasklets.createContext(countingInit);
            for (let i = 0; i < 5; i++) await ctx.run(countCall);

            const contextMessages = postMessage.mock.calls.map(([msg]) => msg).filter(msg => msg && msg.context);
            expect(contextMessages).toHaveLength(6); // warm-up + 5 tasks
            expect(contextMessages.filter(msg => msg.context.init !== undefined)).toHaveLength(1);
        });

        test('each worker builds its own env', async () => {
            mockPlentyOfMemory();
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 2 });
            const ctx = await tasklets.createContext(countingInit);

            const results = await Promise.all(Array.from({ length: 8 }, () => ctx.run((env) => {
                const start = Date.now();
                while (Date.now() - start < 30) { }
                return [env.id, ++env.calls];
            })));

            const byEnv = new Map();
            for (const [id, calls] of results) byEnv.set(id, [...(byEnv.get(id) || []), calls]);
            expect(tasklets.getStats().totalWorkers).toBe(2);
            expect(byEnv.size).toBe(2);
            // Calls are counted per env: each env saw 1..n
            for (const calls of byEnv.values()) {
                expect(calls.sort((a, b) => a - b)).toEqual(calls.map((_, i) => i + 1));
            }
        });

        test('contexts are isolated from each other', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const a = await tasklets.createContext((name) => ({ name }), 'a');
            const b = await tasklets.createContext((name) => ({ name }), 'b');
            await expect(a.run((env) => env.name)).resolves.toBe('a');
            await expect(b.run((env) => env.name)).resolves.toBe('b');
            await expect(tasklets.run((x) => x * 2, 21)).resolves.toBe(42);
        });

        test('re-creates the env lazily after a worker is terminated', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(countingInit);
            const [firstId] = await ctx.run(countCall);

            await expect(ctx.run({ task: spin, timeout: 100 })).rejects.toMatchObject({ code: 'ERR_TASK_TIMEOUT' });

            const [secondId, calls] = await ctx.run(countCall);
            expect(secondId).not.toBe(firstId);
            expect(calls).toBe(1);
        });

        test('a failed init is retried by the next task on that worker', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(() => {
                if (globalThis.failNextInit) {
                    globalThis.failNextInit = false;
                    throw new Error('flaky init');
                }
                return { ok: true };
            });

            // Replace the worker (its env is lost), then make the next init fail once
            await expect(ctx.run({ task: spin, timeout: 100 })).rejects.toThrow('timed out');
            await tasklets.run(() => { globalThis.failNextInit = true; });

            const failed = ctx.run((env) => env.ok);
            await expect(failed).rejects.toThrow('Context initialization failed: flaky init');
            await expect(failed).rejects.toMatchObject({ code: 'ERR_CONTEXT_INIT' });
            await expect(ctx.run((env) => env.ok)).resolves.toBe(true);
        });
    });

    describe('MODULE: init', () => {
        test('uses the exported function as init, with require() available', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(`MODULE:${initModule}`, 'model');
            await expect(ctx.run((env) => [env.label, env.sep])).resolves.toEqual(['model', path.sep]);
        });

        test('uses a non-function export as the env itself', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext({ init: `MODULE:${valueModule}` });
            await expect(ctx.run((env, i) => env.table[i], 2)).resolves.toBe(3);
        });

        test('respects allowedModules', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, allowedModules: [valueModule] });
            await expect(tasklets.createContext(`MODULE:${initModule}`))
                .rejects.toThrow(`Context initialization failed: Module loading denied: ${initModule} not in allowlist`);
            const ctx = await tasklets.createContext(`MODULE:${valueModule}`);
            await expect(ctx.run((env) => env.table.length)).resolves.toBe(3);
        });

        test('context tasks may be MODULE: references too', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const marker = path.join(os.tmpdir(), `tasklets-ctx-task-${process.pid}-${Date.now()}`);
            const ctx = await tasklets.createContext((m) => ({ marker: m, calls: 7 }), marker);
            try {
                // The module's export is called as task(env)
                await ctx.run(`MODULE:${disposeModule}`);
                expect(fs.readFileSync(marker, 'utf8')).toBe('7');
            } finally {
                fs.rmSync(marker, { force: true });
            }
        });
    });

    describe('close()', () => {
        test('rejects new tasks and lets in-flight tasks finish', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(() => ({ value: 'env' }));

            const slow = ctx.run(async (env) => {
                await new Promise(r => setTimeout(r, 100));
                return env.value;
            });
            const queued = ctx.run((env) => env.value + '-queued');
            const closing = ctx.close();

            expect(ctx.closed).toBe(true);
            await expect(ctx.run(() => 1)).rejects.toMatchObject({ code: 'ERR_CONTEXT_CLOSED' });
            await expect(slow).resolves.toBe('env');
            await expect(queued).resolves.toBe('env-queued');
            await expect(closing).resolves.toBeUndefined();
            expect(ctx.close()).toBe(closing); // idempotent
            expect(tasklets.contexts.size).toBe(0);
        });

        test('runs dispose(env) in every worker holding the context', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const marker = path.join(os.tmpdir(), `tasklets-ctx-dispose-${process.pid}-${Date.now()}`);
            try {
                const ctx = await tasklets.createContext({
                    init: (m) => ({ marker: m, calls: 0 }),
                    args: [marker],
                    dispose: `MODULE:${disposeModule}`
                });
                for (let i = 0; i < 3; i++) await ctx.run((env) => ++env.calls);
                await ctx.close();
                expect(fs.readFileSync(marker, 'utf8')).toBe('3');
            } finally {
                fs.rmSync(marker, { force: true });
            }
        });

        test('rejects with ERR_CONTEXT_DISPOSE when dispose throws', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext({
                init: () => ({}),
                dispose: () => { throw new Error('cannot dispose'); }
            });
            await expect(ctx.close()).rejects.toMatchObject({
                code: 'ERR_CONTEXT_DISPOSE',
                message: 'Context dispose failed: cannot dispose'
            });
            await expect(tasklets.run(() => 'ok')).resolves.toBe('ok');
        });

        test('drops the env, so a new context starts fresh', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const dispose = (env) => { globalThis.disposedCalls = env.calls; };
            const ctx = await tasklets.createContext({ init: countingInit, dispose });
            await ctx.run(countCall);
            await ctx.run(countCall);
            await ctx.close();
            await expect(tasklets.run(() => globalThis.disposedCalls)).resolves.toBe(2);
        });
    });

    describe('pool machinery', () => {
        test('AbortSignal cancels a running context task', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(() => ({}));
            const controller = new AbortController();
            const promise = ctx.run({ task: spin, signal: controller.signal });
            setTimeout(() => controller.abort(), 50);
            await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
            await expect(ctx.run(() => 'still alive')).resolves.toBe('still alive');
        });

        test('shutdown rejects pending context tasks and closes all contexts', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(() => ({}));
            const running = ctx.run(spin);
            const queued = ctx.run(() => 1);

            await tasklets.shutdown();

            await expect(running).rejects.toMatchObject({ code: 'ERR_TASKLETS_TERMINATED' });
            await expect(queued).rejects.toMatchObject({ code: 'ERR_TASKLETS_TERMINATED' });
            expect(ctx.closed).toBe(true);
            await expect(ctx.run(() => 1)).rejects.toMatchObject({ code: 'ERR_CONTEXT_CLOSED' });
            await expect(ctx.close()).resolves.toBeUndefined();
        });

        test('BigInt results are still rejected', async () => {
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
            const ctx = await tasklets.createContext(() => ({}));
            await expect(ctx.run(() => 10n)).rejects.toThrow('Serialization of bigint is explicitly disabled');
        });

        test('static Tasklets.createContext uses the default pool', async () => {
            tasklets = Tasklets;
            Tasklets.configure({ logging: 'none' });
            const ctx = await Tasklets.createContext((n) => ({ n }), 5);
            await expect(ctx.run((env, m) => env.n * m, 4)).resolves.toBe(20);
            await ctx.close();
        });
    });
});

describe('Worker contexts combined with priority, transfer and idle workers', () => {
    let tasklets;

    afterEach(async () => {
        jest.restoreAllMocks();
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
    });

    test('context tasks honor priority', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, minWorkers: 1 });
        const ctx = await tasklets.createContext(() => ({ base: 100 }));
        const blocker = tasklets.run(() => new Promise(r => setTimeout(r, 150)));
        const order = [];
        const low = ctx.run({ task: (env) => env.base + 1, priority: 'low' }).then(v => order.push(v));
        const high = ctx.run({ task: (env) => env.base + 2, priority: 'high' }).then(v => order.push(v));
        expect(tasklets.getStats().queuedByPriority).toEqual({ high: 1, normal: 0, low: 1 });
        await Promise.all([blocker, low, high]);
        expect(order).toEqual([102, 101]);
    });

    test('context tasks can transfer buffers in and out', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const ctx = await tasklets.createContext(() => ({ scale: 3 }));
        const input = new Float64Array([1, 2, 3]);
        const out = await ctx.run({
            task: (env, data) => { const r = data.map(x => x * env.scale); return transfer(r, [r.buffer]); },
            args: [input],
            transfer: [input.buffer]
        });
        expect(input.byteLength).toBe(0); // moved, not copied
        expect(Array.from(out)).toEqual([3, 6, 9]);
    });

    test('a context init that failed to send is sent again with the next task', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, minWorkers: 1 });
        const ctx = await tasklets.createContext(() => ({ ready: true }));
        const [workerObj] = tasklets.workerPool;
        workerObj.contexts.clear(); // as if this worker had never received the init

        const sent = [];
        const post = workerObj.worker.postMessage.bind(workerObj.worker);
        jest.spyOn(workerObj.worker, 'postMessage').mockImplementation((msg, list) => {
            post(msg, list); // throws DataCloneError for the nested function below
            sent.push(msg);
        });

        await expect(ctx.run((env, v) => v, { fn() { } })).rejects.toThrow();
        await expect(ctx.run((env) => env.ready)).resolves.toBe(true);
        expect(sent.at(-1).context.init).toBeDefined();
    });

    test('a top-level close() keeps the process alive until dispose has run', () => {
        const script = `
            const Tasklets = require(${JSON.stringify(path.join(__dirname, '../../lib/index'))});
            const pool = new Tasklets({ logging: 'none', maxWorkers: 1 });
            (async () => {
                const ctx = await pool.createContext({
                    init: () => ({}),
                    dispose: () => new Promise(r => setTimeout(r, 300))
                });
                await ctx.close();
                console.log('closed');
            })();`;
        const healthy = 'process.constrainedMemory = () => 0; process.availableMemory = () => require("os").totalmem() / 2;';
        const res = require('child_process').spawnSync(process.execPath, ['-e', healthy + script], { encoding: 'utf8', timeout: 15000 });
        expect(res.stderr).toBe('');
        expect(res.stdout).toContain('closed');
    });
});
