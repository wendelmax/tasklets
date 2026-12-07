const os = require('os');
const Tasklets = require('../../lib/index');
const { getMemoryInfo, getDefaultParallelism } = require('../../lib/system');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function mockMemory({ hostTotal, constrained, available }) {
    jest.spyOn(os, 'totalmem').mockReturnValue(hostTotal);
    jest.spyOn(process, 'constrainedMemory').mockReturnValue(constrained);
    jest.spyOn(process, 'availableMemory').mockReturnValue(available);
}

describe('Container-aware system resources', () => {
    let tasklets;

    afterEach(async () => {
        if (tasklets) {
            try { await tasklets.shutdown(); } catch (e) { /* ignore */ }
            tasklets = null;
        }
        jest.restoreAllMocks();
    });

    describe('getMemoryInfo()', () => {
        test('uses host total when the process is not constrained', () => {
            mockMemory({ hostTotal: 1000, constrained: 0, available: 250 });
            const info = getMemoryInfo();
            expect(info.total).toBe(1000);
            expect(info.free).toBe(250);
            expect(info.freePercent).toBeCloseTo(25);
            expect(info.usedPercent).toBeCloseTo(75);
        });

        test('treats a huge constrainedMemory sentinel as unconstrained', () => {
            mockMemory({ hostTotal: 16 * GiB, constrained: 2 ** 64, available: 8 * GiB });
            const info = getMemoryInfo();
            expect(info.total).toBe(16 * GiB);
            expect(info.freePercent).toBeCloseTo(50);
        });

        test('uses the cgroup limit instead of host memory inside a container', () => {
            // Host has plenty of RAM, but the container is limited to 512 MiB with 20 MiB left
            mockMemory({ hostTotal: 16 * GiB, constrained: 512 * MiB, available: 20 * MiB });
            const info = getMemoryInfo();
            expect(info.total).toBe(512 * MiB);
            expect(info.free).toBe(20 * MiB);
            expect(info.freePercent).toBeLessThan(5);
        });

        test('clamps available memory to the total', () => {
            mockMemory({ hostTotal: 1000, constrained: 0, available: 5000 });
            const info = getMemoryInfo();
            expect(info.free).toBe(1000);
            expect(info.usedPercent).toBe(0);
        });
    });

    describe('getDefaultParallelism()', () => {
        test('matches os.availableParallelism() and is always >= 1', () => {
            expect(getDefaultParallelism()).toBe(os.availableParallelism());
            expect(getDefaultParallelism()).toBeGreaterThanOrEqual(1);
        });

        test('is used as the default maxWorkers even if os.cpus() is empty', () => {
            jest.spyOn(os, 'cpus').mockReturnValue([]);
            tasklets = new Tasklets({ logging: 'none' });
            expect(tasklets.getStats().config.maxWorkers).toBe(os.availableParallelism());
            tasklets.configure({ maxWorkers: 'auto' });
            expect(tasklets.getStats().config.maxWorkers).toBe(os.availableParallelism());
        });
    });

    describe('pool behavior under container memory pressure', () => {
        test('adaptive safety caps the pool to 1 worker when the container is nearly full', () => {
            mockMemory({ hostTotal: 16 * GiB, constrained: 512 * MiB, available: 20 * MiB });
            tasklets = new Tasklets({ logging: 'none', maxWorkers: 8 });
            const health = tasklets.adaptiveManager.checkSystemHealth();
            expect(health.isMemoryPressured).toBe(true);
            expect(health.effectiveMax).toBe(1);
        });

        test('maxMemory blocks spawning based on container usage, not host usage', () => {
            mockMemory({ hostTotal: 16 * GiB, constrained: 512 * MiB, available: 50 * MiB });
            jest.spyOn(os, 'freemem').mockReturnValue(15 * GiB); // host looks almost empty
            tasklets = new Tasklets({ logging: 'none', maxMemory: 80, maxWorkers: 2 });

            const pending = tasklets.run(() => 'queued');
            pending.catch(() => { }); // rejected on shutdown

            const stats = tasklets.getStats();
            expect(stats.totalWorkers).toBe(0);
            expect(stats.queuedTasks).toBe(1);
        });

        test('getHealth() reports container memory usage', () => {
            mockMemory({ hostTotal: 16 * GiB, constrained: 512 * MiB, available: 128 * MiB });
            tasklets = new Tasklets({ logging: 'none' });
            expect(tasklets.getHealth().memoryUsagePercent).toBeCloseTo(75);
        });
    });
});
