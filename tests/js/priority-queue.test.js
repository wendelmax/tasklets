const Tasklets = require('../../lib/index');
const { PriorityQueue } = require('../../lib/queue');

function drainOrder(q) {
    const out = [];
    let item;
    while ((item = q.shift()) !== undefined) out.push(item);
    return out;
}

describe('PriorityQueue', () => {
    test('is FIFO within a level', () => {
        const q = new PriorityQueue();
        ['a', 'b', 'c'].forEach(x => q.push(x));
        expect(drainOrder(q)).toEqual(['a', 'b', 'c']);
    });

    test('serves high before normal before low', () => {
        const q = new PriorityQueue();
        q.push('low1', 'low');
        q.push('normal1', 'normal');
        q.push('high1', 'high');
        q.push('normal2');
        q.push('high2', 'high');
        expect(drainOrder(q)).toEqual(['high1', 'high2', 'normal1', 'normal2', 'low1']);
    });

    test('aging serves a starved low task after agingLimit skips', () => {
        const q = new PriorityQueue({ agingLimit: 3 });
        q.push('L', 'low');
        for (let i = 1; i <= 6; i++) q.push(`H${i}`, 'high');
        expect(drainOrder(q)).toEqual(['H1', 'H2', 'H3', 'L', 'H4', 'H5', 'H6']);
    });

    test('aging also protects normal from high, and low from normal', () => {
        const q = new PriorityQueue({ agingLimit: 2 });
        q.push('N', 'normal');
        q.push('L', 'low');
        ['H1', 'H2', 'H3'].forEach(h => q.push(h, 'high'));
        // L and N are both skipped by H1, H2 -> L is served first (lowest starved level), then N
        expect(drainOrder(q)).toEqual(['H1', 'H2', 'L', 'N', 'H3']);
    });

    test('agingLimit 0 is strict priority', () => {
        const q = new PriorityQueue({ agingLimit: 0 });
        q.push('L', 'low');
        for (let i = 1; i <= 50; i++) q.push(`H${i}`, 'high');
        const order = drainOrder(q);
        expect(order[order.length - 1]).toBe('L');
    });

    test('remove, sizes and drain', () => {
        const q = new PriorityQueue();
        const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' };
        q.push(a, 'high');
        q.push(b, 'low');
        q.push(c, 'low');
        expect(q.sizes()).toEqual({ high: 1, normal: 0, low: 2 });
        expect(q.remove(b, 'low')).toBe(true);
        expect(q.remove(b)).toBe(false);
        expect(q.size).toBe(2);
        expect(q.drain()).toEqual([a, c]);
        expect(q.size).toBe(0);
        expect(q.shift()).toBeUndefined();
    });

    test('aging counter resets when the starved level empties', () => {
        const q = new PriorityQueue({ agingLimit: 2 });
        const low = { id: 'L' };
        q.push(low, 'low');
        q.push('H1', 'high');
        q.shift(); // H1, low skipped once
        q.remove(low);
        q.push('L2', 'low');
        ['H2', 'H3'].forEach(h => q.push(h, 'high'));
        expect(drainOrder(q)).toEqual(['H2', 'H3', 'L2']);
    });
});

describe('Tasklets task priority', () => {
    let tasklets;

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
    });

    // With one worker busy, queued tasks run one at a time, so the order in
    // which their promises settle is the order in which they were dispatched.
    async function executionOrder(pool, entries) {
        const order = [];
        const blocker = pool.run(() => new Promise(r => setTimeout(r, 150)));
        const runs = entries.map(([name, opts]) =>
            pool.run({ task: (n) => n, args: [name], ...opts }).then(n => order.push(n)));
        await Promise.all([blocker, ...runs]);
        return order;
    }

    test('queued high-priority tasks run before normal and low ones', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const order = await executionOrder(tasklets, [
            ['low-1', { priority: 'low' }],
            ['normal-1', {}],
            ['high-1', { priority: 'high' }],
            ['normal-2', { priority: 'normal' }],
            ['high-2', { priority: 'high' }]
        ]);
        expect(order).toEqual(['high-1', 'high-2', 'normal-1', 'normal-2', 'low-1']);
    });

    test('without priority the queue stays FIFO', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const names = ['a', 'b', 'c', 'd', 'e'];
        const order = await executionOrder(tasklets, names.map(n => [n, {}]));
        expect(order).toEqual(names);
    });

    test('priorityAging keeps low-priority work from starving', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1, priorityAging: 2 });
        const order = await executionOrder(tasklets, [
            ['low', { priority: 'low' }],
            ['h1', { priority: 'high' }],
            ['h2', { priority: 'high' }],
            ['h3', { priority: 'high' }]
        ]);
        expect(order).toEqual(['h1', 'h2', 'low', 'h3']);
        expect(tasklets.getStats().config.priorityAging).toBe(2);
    });

    test('rejects invalid priorities and aging values', async () => {
        tasklets = new Tasklets({ logging: 'none' });
        await expect(tasklets.run({ task: () => 1, priority: 'urgent' })).rejects.toThrow("priority must be 'high', 'normal' or 'low'");
        await expect(tasklets.run({ task: () => 1, priority: 1 })).rejects.toThrow('priority must be');
        expect(() => new Tasklets({ priorityAging: -1 })).toThrow('priorityAging must be a non-negative integer');
        expect(() => tasklets.configure({ priorityAging: 1.5 })).toThrow('priorityAging must be');
    });

    test('batch and runAll accept a default priority with per-task overrides', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const order = [];
        const blocker = tasklets.run(() => new Promise(r => setTimeout(r, 150)));
        const background = tasklets.batch(
            ['b1', 'b2'].map(n => ({ name: n, task: (x) => x, args: [n] })),
            { priority: 'low' }
        ).then(rs => rs.forEach(r => order.push(r.result)));
        const urgent = tasklets.runAll(
            [{ task: (x) => x, args: ['u1'] }, { task: (x) => x, args: ['u2'], priority: 'normal' }],
            { priority: 'high' }
        ).then(rs => rs.forEach(r => order.push(r)));

        expect(tasklets.getStats().queuedByPriority).toEqual({ high: 1, normal: 1, low: 2 });
        await Promise.all([blocker, background, urgent]);
        // runAll resolves after its normal task, batch after both low tasks
        expect(order).toEqual(['u1', 'u2', 'b1', 'b2']);
    });

    test('aborting a queued prioritized task removes it from its level', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const blocker = tasklets.run(() => new Promise(r => setTimeout(r, 100)));
        const controller = new AbortController();
        const high = tasklets.run({ task: () => 'h', priority: 'high', signal: controller.signal });
        const low = tasklets.run({ task: () => 'l', priority: 'low' });
        expect(tasklets.getStats().queuedByPriority).toEqual({ high: 1, normal: 0, low: 1 });

        controller.abort();
        await expect(high).rejects.toMatchObject({ name: 'AbortError' });
        expect(tasklets.getStats().queuedByPriority).toEqual({ high: 0, normal: 0, low: 1 });
        await blocker;
        await expect(low).resolves.toBe('l');
    });

    test('shutdown rejects queued tasks of every priority', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const blocker = tasklets.run(() => new Promise(r => setTimeout(r, 1000)));
        const queued = ['high', 'normal', 'low'].map(p => tasklets.run({ task: () => p, priority: p }));
        const expectations = [blocker, ...queued].map(p => expect(p).rejects.toMatchObject({ code: 'ERR_TASKLETS_TERMINATED' }));
        await tasklets.shutdown();
        await Promise.all(expectations);
        expect(tasklets.getStats().queuedTasks).toBe(0);
    });

    test('retry accepts a priority', async () => {
        tasklets = new Tasklets({ logging: 'none', maxWorkers: 1 });
        const runSpy = jest.spyOn(tasklets, 'run');
        await expect(tasklets.retry(() => 'ok', { priority: 'high' })).resolves.toBe('ok');
        expect(runSpy.mock.calls[0][0]).toMatchObject({ priority: 'high' });
        runSpy.mockRestore();
    });
});
