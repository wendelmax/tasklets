const path = require('path');
const Tasklets = require('../../lib/index');

const sum = (bytes) => {
    let s = 0;
    for (let i = 0; i < bytes.length; i++) s += bytes[i];
    return s;
};
const spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { } return 'done'; };

describe('Zero-copy transfer', () => {
    let tasklets;

    beforeEach(() => {
        // One worker keeps the queueing tests deterministic on any host
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
    });

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
    });

    describe('arguments', () => {
        test('transfers a typed array: the worker gets the data, the caller buffer is detached', async () => {
            const data = new Uint8Array(1024).fill(2);
            const result = await tasklets.run({ task: sum, args: [data], transfer: [data] });

            expect(result).toBe(2048);
            expect(data.buffer.detached).toBe(true);
            expect(data.byteLength).toBe(0);
        });

        test('accepts ArrayBuffers, DataViews and Buffer.alloc() nested anywhere in args', async () => {
            const ab = new ArrayBuffer(8);
            new Uint8Array(ab).fill(1);
            const dv = new DataView(new ArrayBuffer(4));
            dv.setUint8(0, 5);
            const buf = Buffer.alloc(16, 3);

            const result = await tasklets.run({
                task: (payload) => ({
                    ab: payload.ab.byteLength,
                    dv: payload.nested.dv.getUint8(0),
                    buf: payload.nested.list[0][0]
                }),
                args: [{ ab, nested: { dv, list: [buf] } }],
                transfer: [ab, dv, buf]
            });

            expect(result).toEqual({ ab: 8, dv: 5, buf: 3 });
            expect(ab.detached).toBe(true);
            expect(dv.buffer.detached).toBe(true);
            expect(buf.buffer.detached).toBe(true);
        });

        test('deduplicates entries that share a buffer', async () => {
            const ab = new ArrayBuffer(8);
            const view = new Uint8Array(ab);
            await expect(tasklets.run({ task: (v) => v.length, args: [view], transfer: [ab, view, view] })).resolves.toBe(8);
            expect(ab.detached).toBe(true);
        });

        test('an empty or omitted transfer list copies as before', async () => {
            const data = new Uint8Array(8).fill(1);
            await expect(tasklets.run({ task: sum, args: [data], transfer: [] })).resolves.toBe(8);
            await expect(tasklets.run({ task: sum, args: [data] })).resolves.toBe(8);
            expect(data.buffer.detached).toBe(false);
        });
    });

    describe('validation', () => {
        test.each([
            ['a non-array', () => new ArrayBuffer(8), 'transfer must be an array'],
            ['a pooled Buffer.from()', () => [Buffer.from('small')], 'Buffer.alloc()'],
            ['a subarray view', () => [new Uint8Array(16).subarray(4)], 'part of a larger ArrayBuffer'],
            ['a SharedArrayBuffer', () => [new SharedArrayBuffer(8)], 'SharedArrayBuffer'],
            ['a view over a SharedArrayBuffer', () => [new Uint8Array(new SharedArrayBuffer(8))], 'SharedArrayBuffer'],
            ['a plain object', () => [{}], 'is not transferable'],
            ['a number', () => [42], 'is not transferable']
        ])('rejects %s without dispatching', async (_name, make, message) => {
            const promise = tasklets.run({ task: () => 1, transfer: make() });
            await expect(promise).rejects.toThrow(TypeError);
            await expect(tasklets.run({ task: () => 1, transfer: make() })).rejects.toThrow(message);
            expect(tasklets.getStats().totalTasks).toBe(0); // never dispatched
        });

        test('rejects an already detached buffer', async () => {
            const ab = new ArrayBuffer(8);
            structuredClone(ab, { transfer: [ab] });
            await expect(tasklets.run({ task: () => 1, transfer: [ab] })).rejects.toThrow('detached');
        });

        test('a rejected transfer leaves the caller buffer intact', async () => {
            const ab = new ArrayBuffer(8);
            await expect(tasklets.run({ task: () => 1, args: [ab], transfer: [ab, {}] })).rejects.toThrow(TypeError);
            expect(ab.detached).toBe(false);
        });

        test('retry() refuses transfer', async () => {
            const ab = new ArrayBuffer(8);
            await expect(tasklets.retry(() => 1, { transfer: [ab] })).rejects.toThrow('retry() does not support transfer');
            expect(ab.detached).toBe(false);
        });
    });

    describe('ownership timing', () => {
        test('a queued task keeps its buffer until it is dispatched', async () => {
            const busy = tasklets.run({ task: spin, args: [300] });
            const data = new Uint8Array(4).fill(1);
            const queued = tasklets.run({ task: sum, args: [data], transfer: [data] });

            expect(tasklets.getStats().queuedTasks).toBe(1);
            expect(data.buffer.detached).toBe(false);

            await busy;
            await expect(queued).resolves.toBe(4);
            expect(data.buffer.detached).toBe(true);
        });

        test('aborting a queued task leaves the caller its buffer', async () => {
            const busy = tasklets.run({ task: spin, args: [300] });
            const controller = new AbortController();
            const data = new Uint8Array(4);
            const queued = tasklets.run({ task: sum, args: [data], transfer: [data], signal: controller.signal });

            controller.abort();
            await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
            expect(data.buffer.detached).toBe(false);
            await busy;
        });

        test('a buffer detached while queued rejects that task and the pool keeps working', async () => {
            const busy = tasklets.run({ task: spin, args: [200] });
            const data = new Uint8Array(4).fill(1);
            const first = tasklets.run({ task: sum, args: [data], transfer: [data] });
            const second = tasklets.run({ task: sum, args: [data], transfer: [data] });

            await busy;
            await expect(first).resolves.toBe(4);
            await expect(second).rejects.toThrow();
            await expect(tasklets.run(() => 'still alive')).resolves.toBe('still alive');
            expect(tasklets.getStats().activeTasks).toBe(0);
        });
    });

    describe('results', () => {
        test('a task can transfer its return value with transfer(value, list)', async () => {
            const result = await tasklets.run({
                task: (n) => {
                    const out = new Float64Array(n).fill(1.5);
                    return transfer({ out, n }, [out]);
                },
                args: [1000]
            });
            expect(result.n).toBe(1000);
            expect(result.out.constructor.name).toBe('Float64Array');
            expect(result.out.length).toBe(1000);
            expect(result.out[999]).toBe(1.5);
        });

        test('works with async tasks and positional run()', async () => {
            const result = await tasklets.run(async (n) => {
                const out = new Uint8Array(n).fill(4);
                return transfer(out, [out.buffer]);
            }, 10);
            expect(Array.from(result)).toEqual(new Array(10).fill(4));
        });

        test('plain return values are unchanged', async () => {
            await expect(tasklets.run(() => ({ a: 1 }))).resolves.toEqual({ a: 1 });
            await expect(tasklets.run(() => null)).resolves.toBeNull();
        });

        test('BigInt results are still rejected when wrapped in transfer()', async () => {
            await expect(tasklets.run(() => transfer(10n, []))).rejects.toThrow('Serialization of bigint');
        });

        test('an invalid transfer list in the worker rejects the task', async () => {
            await expect(tasklets.run(() => transfer('x', [Buffer.from('pooled')]))).rejects.toThrow('Buffer.alloc()');
            await expect(tasklets.run(() => transfer('x', 'nope'))).rejects.toThrow('transfer must be an array');
        });

        test('MODULE: tasks can require the helper from the transfer module', async () => {
            const modulePath = path.join(__dirname, 'transfer-module.cjs');
            const result = await tasklets.run(`MODULE:${modulePath}`, 32);
            expect(result.constructor.name).toBe('Uint8Array');
            expect(result.length).toBe(32);
            expect(result[31]).toBe(9);
        });
    });

    describe('runAll and batch', () => {
        test('task objects accept transfer', async () => {
            const a = new Uint8Array(4).fill(1);
            const b = new Uint8Array(4).fill(2);
            await expect(tasklets.runAll([
                { task: sum, args: [a], transfer: [a] },
                { task: sum, args: [b], transfer: [b] }
            ])).resolves.toEqual([4, 8]);
            expect(a.buffer.detached).toBe(true);
            expect(b.buffer.detached).toBe(true);

            const c = new Uint8Array(4).fill(3);
            const results = await tasklets.batch([{ name: 'c', task: sum, args: [c], transfer: [c] }]);
            expect(results).toEqual([{ name: 'c', result: 12, success: true }]);
            expect(c.buffer.detached).toBe(true);
        });
    });
});
