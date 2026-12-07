/**
 * Copyright (c) 2025 Jackson Wendel Santos Sá
 * Licensed under the MIT License
 *
 * @file index.js
 * @brief Main Tasklets entry point - Native JS implementation
 */

const { Worker } = require('worker_threads');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const MetricsManager = require('./metrics');
const AdaptiveManager = require('./adaptive');
const { getMemoryInfo, getDefaultParallelism } = require('./system');
const { PriorityQueue } = require('./queue');
const { normalizeTransferList } = require('./transfer');

// Automatic coalescing: aim for this many chunks per worker so every worker
// gets work and the load stays balanced, with at most MAX_AUTO_CHUNK tasks
// per message.
const CHUNKS_PER_WORKER = 4;
const MAX_AUTO_CHUNK = 256;

class Tasklets extends EventEmitter {
    constructor(config = {}) {
        super();
        this.maxWorkers = config.maxWorkers || config.workers || getDefaultParallelism();
        this.minWorkers = config.minWorkers ?? 1; // Workers kept warm (0 = fully lazy)
        this.prewarm = config.prewarm ?? true; // Spawn minWorkers eagerly and keep them replenished
        this.idleTimeout = config.idleTimeout || 5000; // 5 seconds
        this.globalTimeout = config.timeout || 0; // 0 = no timeout
        this.loggingLevel = config.logging || 'error'; // 'debug' | 'info' | 'warn' | 'error' | 'none'
        this.maxMemory = config.maxMemory || 0; // 0 = no limit, value in % of total system memory
        this.allowedModules = config.allowedModules || null; // Optional allowlist

        this.workerPool = [];     // { worker, busy, lastUsed }
        this.idleWorkers = new Set(); // workerObj references for O(1) idle lookup
        this.workerMap = new WeakMap(); // Worker → workerObj O(1) lookup
        this.terminatingWorkers = new WeakSet(); // workers we terminated on purpose
        this.activeTasks = new Map();
        // Priority levels with O(1) FIFO rings; aging keeps low priority from starving
        this.taskQueue = new PriorityQueue({ agingLimit: Tasklets._parseAging(config.priorityAging, 10) });
        this.fnCache = new WeakMap(); // function → string cache
        this.workerScript = path.join(__dirname, 'worker.js');
        this.nextTaskId = 1;
        this.isTerminated = false;

        // Worker contexts (long-lived per-worker state)
        this.contexts = new Map();          // context id → context record
        this.nextContextId = 1;
        this.pendingDisposals = new Map();  // disposeId → { worker, resolve, error }
        this.nextDisposeId = 1;

        // Generate a secret token for worker authentication
        this.workerSecret = this._generateSecret();

        // Modular Managers
        this.metricsManager = new MetricsManager();
        this.adaptiveManager = new AdaptiveManager(this);

        // Maintenance loop
        this.maintenanceInterval = setInterval(() => this._maintenance(), 2000);
        if (typeof this.maintenanceInterval.unref === 'function') {
            this.maintenanceInterval.unref();
        }

        // Pre-warm: first task dispatches to a ready worker instead of paying spawn latency.
        // Idle workers are unref'd, so this never keeps the process alive on its own.
        if (this.prewarm) this._fillMinWorkers();
    }

    // --- Logging ---
    static _LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3, none: 4 };

    _log(level, ...args) {
        const threshold = Tasklets._LOG_LEVELS[this.loggingLevel] ?? 3;
        const msgLevel = Tasklets._LOG_LEVELS[level] ?? 0;
        if (msgLevel >= threshold) {
            const prefix = `[tasklets:${level}]`;
            if (level === 'error') console.error(prefix, ...args);
            else if (level === 'warn') console.warn(prefix, ...args);
            else console.log(prefix, ...args);
        }
    }

    _generateSecret() {
        return crypto.randomBytes(32).toString('hex');
    }

    _fnToString(fn) {
        let cached = this.fnCache.get(fn);
        if (!cached) {
            cached = fn.toString();
            this.fnCache.set(fn, cached);
        }
        return cached;
    }

    _maintenance() {
        if (this.isTerminated) return;
        const now = Date.now();

        // 1. Scale Down: Remove idle workers if > minWorkers
        if (this.workerPool.length > this.minWorkers) {
            const idleThreshold = this.idleTimeout;
            const idleWorkers = this.workerPool.filter(w => !w.busy && (now - w.lastUsed > idleThreshold));

            while (idleWorkers.length > 0 && this.workerPool.length > this.minWorkers) {
                const w = idleWorkers.pop();
                this._log('debug', `Terminating idle worker (idle for ${now - w.lastUsed}ms)`);
                this._terminateWorker(w);
            }
        }

        // 2. Adaptive Heuristics (Externalized)
        // (Task timeouts use a per-task timer armed in _dispatch, not polling.)
        this.adaptiveManager.checkSystemHealth();

        if (this.adaptiveManager.shouldProactivelySpawn()) {
            const workerObj = this._spawnWorker();
            if (workerObj) {
                this._releaseWorker(workerObj);
                this._processQueue();
            }
        }

        // 3. Replenish warm workers lost to timeouts, aborts or crashes
        if (this.prewarm) this._fillMinWorkers();
    }

    _terminateWorker(workerObj) {
        // Intentional termination: the 'exit' handler must not report it as a crash
        this.terminatingWorkers.add(workerObj.worker);
        // First reject any pending tasks on this worker
        this._cleanupWorkerTasks(workerObj.worker, 'Worker was terminated by Tasklets');
        // Actual termination happens inside _cleanupWorkerTasks via pool logic
        // but we ensure the thread is killed here if not already handled
        workerObj.worker.terminate().catch(() => { });
    }

    _getWorker() {
        // 1. O(1) idle worker lookup via Set
        if (this.idleWorkers.size > 0) {
            const workerObj = this.idleWorkers.values().next().value;
            this.idleWorkers.delete(workerObj);
            return workerObj;
        }

        return this._spawnWorker();
    }

    /**
     * Spawns a worker if pool capacity and memory limits allow it. The returned
     * worker is not in the idle set: the caller either dispatches to it or
     * hands it to _releaseWorker().
     */
    _spawnWorker() {
        // 1. Check pool capacity with adaptive limits
        const effectiveMax = this.adaptiveManager.getEffectiveMax();
        if (this.workerPool.length >= effectiveMax) {
            return null;
        }

        // 2. Check maxMemory before spawning
        if (this.maxMemory > 0) {
            if (getMemoryInfo().usedPercent > this.maxMemory) {
                this._log('warn', `Memory limit reached. Not spawning new worker.`);
                return null;
            }
        }

        // 3. Spawn new worker
        this._log('debug', `Spawning worker ${this.workerPool.length + 1}/${effectiveMax}`);
        const worker = new Worker(this.workerScript, {
            workerData: {
                secret: this.workerSecret,
                allowedModules: this.allowedModules
            }
        });
        this._initWorker(worker);
        // contexts: ids of the worker contexts whose init was sent to this worker
        const workerObj = {
            worker, busy: false, lastUsed: Date.now(), online: false, pendingTimeoutTask: null,
            ready: null, contexts: new Set(), pendingDisposals: 0
        };
        // Resolves once the thread runs (or exits before that), for warmup()
        workerObj.ready = new Promise(resolve => {
            worker.once('online', resolve);
            worker.once('exit', resolve);
        });
        // Thread startup must not count against a task's timeout: if a task is
        // dispatched before the worker is online, its timer is armed here.
        worker.once('online', () => {
            workerObj.online = true;
            const task = workerObj.pendingTimeoutTask;
            workerObj.pendingTimeoutTask = null;
            if (task) this._armTimeout(task);
        });
        this.workerPool.push(workerObj);
        this.workerMap.set(worker, workerObj);
        return workerObj;
    }

    _initWorker(worker) {
        worker.on('message', (msg) => {
            if (msg && msg.type === 'contextDisposed') {
                this._onContextDisposed(msg);
                return;
            }

            // A failed (or missing) context init is not cached by the worker:
            // send the init again with the next task for that context.
            if (msg.contextError) {
                const workerObj = this.workerMap.get(worker);
                if (workerObj) workerObj.contexts.delete(msg.contextId);
            }

            const task = this.activeTasks.get(msg.taskId);
            if (!task) return; // already settled (e.g. aborted or timed out)

            this.activeTasks.delete(msg.taskId);
            if (msg.results) {
                this._settle(task, null, msg.results); // coalesced chunk
            } else {
                let error = null;
                if (msg.error) {
                    error = new Error(msg.error);
                    if (msg.contextError === 'init') error.code = 'ERR_CONTEXT_INIT';
                }
                this._settle(task, error, msg.result);
            }

            const duration = Date.now() - task.startTime;
            this.metricsManager.recordTaskEnd(duration, task.count);

            const workerObj = this.workerMap.get(worker);
            if (workerObj) {
                this._releaseWorker(workerObj);
                this._processQueue();
            }
        });

        worker.on('error', (err) => {
            this._log('error', 'Worker Error:', err);
            this._cleanupWorkerTasks(worker, `Worker error: ${err.message}`);
        });

        worker.on('exit', (code) => {
            if (code !== 0 && !this.isTerminated && !this.terminatingWorkers.has(worker)) {
                this._log('error', `Worker exited with code ${code}`);
                this._cleanupWorkerTasks(worker, `Worker exited unexpectedly with code ${code}`);
            }
        });
    }

    _cleanupWorkerTasks(worker, errorMessage) {
        // 1. Reject all tasks assigned to this worker
        for (const [taskId, task] of this.activeTasks.entries()) {
            if (task.worker === worker) {
                this.activeTasks.delete(taskId);
                this._settle(task, new Error(errorMessage));
            }
        }

        // A dead worker's context state is gone: nothing left to dispose
        for (const [disposeId, disposal] of this.pendingDisposals) {
            if (disposal.worker === worker) {
                this.pendingDisposals.delete(disposeId);
                disposal.resolve();
            }
        }

        // 2. Remove worker from pool, map, and idle set
        const workerObj = this.workerMap.get(worker);
        if (workerObj) {
            this.idleWorkers.delete(workerObj);
            const idx = this.workerPool.indexOf(workerObj);
            if (idx !== -1) this.workerPool.splice(idx, 1);
            this.workerMap.delete(worker);
        }

        this._processQueue();
    }

    static _parseAging(value, fallback) {
        if (value === undefined) return fallback;
        const val = Number(value);
        if (!Number.isInteger(val) || val < 0) throw new TypeError('priorityAging must be a non-negative integer (0 = strict priority)');
        return val;
    }

    _queueSize() {
        return this.taskQueue.size;
    }

    _queueShift() {
        return this.taskQueue.shift() ?? null;
    }

    _queueRemove(task) {
        return this.taskQueue.remove(task, task.priority);
    }

    _processQueue() {
        if (this._queueSize() === 0) return;

        const workerObj = this._getWorker();
        if (!workerObj) return;

        const task = this._queueShift();
        if (!task) {
            this._releaseWorker(workerObj);
            return;
        }

        this._dispatch(workerObj, task);
    }

    _releaseWorker(workerObj) {
        workerObj.busy = false;
        workerObj.lastUsed = Date.now();
        this.idleWorkers.add(workerObj);
        // An idle worker must not keep the process alive
        workerObj.worker.unref();
    }

    /**
     * Spawns idle workers until the pool holds minWorkers (bounded by the
     * adaptive/memory limits). Returns the workers spawned.
     */
    _fillMinWorkers(target = this.minWorkers) {
        const spawned = [];
        if (this.isTerminated) return spawned;
        while (this.workerPool.length < target) {
            const workerObj = this._spawnWorker();
            if (!workerObj) break;
            this._releaseWorker(workerObj);
            spawned.push(workerObj);
        }
        return spawned;
    }

    /**
     * Spawns workers up to `count` (default: minWorkers) and resolves once they
     * are running, with the number of ready workers in the pool.
     */
    async warmup(count = this.minWorkers) {
        if (this.isTerminated) throw new Error('Tasklets instance is terminated');
        if (!Number.isInteger(count) || count < 0) throw new TypeError('count must be a non-negative integer');
        this._fillMinWorkers(count);
        // Keep starting workers ref'd while someone awaits them, otherwise a
        // top-level `await pool.warmup()` could let the process exit early.
        const starting = this.workerPool.filter(w => !w.online);
        for (const w of starting) w.worker.ref();
        await Promise.all(starting.map(w => w.ready));
        for (const w of starting) {
            if (!w.busy && this.workerMap.has(w.worker)) w.worker.unref();
        }
        return this.workerPool.filter(w => w.online).length;
    }

    /**
     * Sends a task to a worker and arms its timeout. The timeout measures
     * execution time: it starts when the task reaches a running worker, so
     * neither queue wait nor worker startup counts.
     */
    _dispatch(workerObj, task) {
        workerObj.worker.ref(); // a busy worker keeps the process alive until it answers
        task.taskId = this.nextTaskId++;

        // Buffers in task.transfer are detached here, not when run() was called.
        // postMessage() throws synchronously if the message cannot be cloned
        // (e.g. a buffer was detached while the task sat in the queue): reject
        // the task and hand the worker to the next one.
        const message = task.batch ? {
            taskId: task.taskId,
            batch: task.batch,
            secret: this.workerSecret
        } : {
            taskId: task.taskId,
            task: typeof task.taskFn === 'function' ? this._fnToString(task.taskFn) : task.taskFn,
            args: task.args,
            secret: this.workerSecret
        };

        // Context task: send the init only to workers that do not have it yet
        const ctx = task.context;
        const sendsInit = ctx != null && !workerObj.contexts.has(ctx.id);
        if (ctx) {
            message.context = sendsInit ? { id: ctx.id, init: ctx.init, args: ctx.args } : { id: ctx.id };
        }

        try {
            workerObj.worker.postMessage(message, task.transfer);
            // Only now has the init reached the worker
            if (sendsInit) workerObj.contexts.add(ctx.id);
        } catch (err) {
            task.dispatchFailed = true;
            this._settle(task, err);
            this._releaseWorker(workerObj);
            this._processQueue();
            return;
        }

        this.metricsManager.recordTaskStart(task.count);
        task.worker = workerObj.worker;
        this.activeTasks.set(task.taskId, task);
        workerObj.busy = true;
        this.idleWorkers.delete(workerObj);

        if (task.timeout > 0) {
            if (workerObj.online) this._armTimeout(task);
            else workerObj.pendingTimeoutTask = task;
        }
    }

    _armTimeout(task) {
        if (task.settled || task.timer) return;
        task.timer = setTimeout(() => {
            this._log('warn', `Task ${task.taskId} timed out after ${task.timeout}ms`);
            const err = new Error(`Task timed out after ${task.timeout}ms`);
            err.name = 'TimeoutError';
            err.code = 'ERR_TASK_TIMEOUT';
            this._abortTask(task, err);
        }, task.timeout);
    }

    /**
     * Settles a task exactly once and releases its timer and abort listener.
     */
    _settle(task, error, result) {
        if (task.settled) return false;
        task.settled = true;
        this._releaseTaskResources(task);
        if (error) task.reject(error);
        else task.resolve(result);
        return true;
    }

    _releaseTaskResources(task) {
        if (task.timer) {
            clearTimeout(task.timer);
            task.timer = null;
        }
        if (task.onAbort) {
            task.signal.removeEventListener('abort', task.onAbort);
            task.onAbort = null;
        }
    }

    /**
     * Cancels a task. A queued task is simply removed from the queue; a running
     * task's worker is terminated, since that is the only way to stop
     * synchronous code. The pool spawns a fresh worker on demand.
     */
    _abortTask(task, reason) {
        if (task.settled) return;

        if (task.worker && this.activeTasks.get(task.taskId) === task) {
            this.activeTasks.delete(task.taskId);
            this._settle(task, reason);
            const workerObj = this.workerMap.get(task.worker);
            if (workerObj) this._terminateWorker(workerObj);
        } else {
            this._queueRemove(task);
            this._settle(task, reason);
        }
    }

    _validateArgs(args) {
        // Validate args are serializable (postMessage uses Structured Clone)
        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (typeof arg === 'function') {
                return new Error(
                    `Argument at index ${i} is a function. Functions cannot be passed as arguments to worker threads. ` +
                    'Only the task itself (first argument) can be a function. ' +
                    'Use MODULE: prefix to load modules inside the worker. ' +
                    'See: https://github.com/wendelmax/tasklets/blob/main/docs/configuration.md#using-module-prefix'
                );
            }
            if (typeof arg === 'symbol') {
                return new Error(
                    `Argument at index ${i} is a Symbol. Symbols are not serializable via postMessage.`
                );
            }
        }
        return null;
    }

    /**
     * run(task, ...args)
     * run({ task, args?, signal?, timeout?, priority?, transfer? })
     */
    run(taskFn, ...args) {
        return this._run(null, taskFn, args);
    }

    /**
     * Shared implementation of run() and context.run(). A context task is a
     * normal pool task that also carries its context record.
     */
    _run(context, taskFn, args) {
        if (this.isTerminated) return Promise.reject(new Error('Tasklets instance is terminated'));

        let signal;
        let timeout = this.globalTimeout;
        let priority = 'normal';
        let transferOption;

        // Options form: run({ task, args, signal, timeout, priority, transfer })
        if (taskFn !== null && typeof taskFn === 'object' && !Array.isArray(taskFn)) {
            const options = taskFn;
            taskFn = options.task;
            args = options.args ?? [];
            signal = options.signal;
            transferOption = options.transfer;
            if (options.timeout !== undefined) timeout = options.timeout;
            if (options.priority !== undefined) priority = options.priority;

            if (!Array.isArray(args)) return Promise.reject(new TypeError('args must be an array'));
            if (signal !== undefined && !(signal instanceof AbortSignal)) {
                return Promise.reject(new TypeError('signal must be an AbortSignal'));
            }
            if (typeof timeout !== 'number' || !(timeout >= 0) || !Number.isFinite(timeout)) {
                return Promise.reject(new TypeError('timeout must be a non-negative finite number (0 = no timeout)'));
            }
            if (!PriorityQueue.isPriority(priority)) {
                return Promise.reject(new TypeError("priority must be 'high', 'normal' or 'low'"));
            }
        }

        if (typeof taskFn !== 'function' && typeof taskFn !== 'string') return Promise.reject(new Error('Task must be a function or a string'));

        const argError = this._validateArgs(args);
        if (argError) return Promise.reject(argError);

        let transfer;
        if (transferOption != null) {
            try {
                transfer = normalizeTransferList(transferOption);
            } catch (err) {
                return Promise.reject(err);
            }
            if (transfer.length === 0) transfer = undefined;
        }

        if (signal?.aborted) return Promise.reject(signal.reason);

        return this._submit(taskFn, args, timeout, signal, null, 1, transfer, priority, context).promise;
    }

    /**
     * Creates a pool task and dispatches or queues it. A coalesced chunk is
     * one pool task carrying `batch` ({ fns, items }) and `count` items;
     * a context task carries its context record.
     * Returns { task, promise }.
     */
    _submit(taskFn, args, timeout, signal, batch, count, transfer, priority = 'normal', context = null) {
        const { promise, resolve, reject } = Promise.withResolvers();
        const task = {
            taskFn, args, transfer, batch, count, resolve, reject, context,
            startTime: Date.now(),
            timeout,
            signal,
            taskId: 0,
            worker: null,
            timer: null,
            onAbort: null,
            settled: false,
            dispatchFailed: false,
            priority
        };

        if (signal) {
            task.onAbort = () => this._abortTask(task, signal.reason);
            signal.addEventListener('abort', task.onAbort, { once: true });
        }

        // FAST PATH: Try to get a worker immediately
        const workerObj = this._getWorker();

        if (workerObj) {
            this._dispatch(workerObj, task);
        } else {
            // SLOW PATH: Queue the task if no worker is available
            this.taskQueue.push(task, priority);
            this._processQueue();
        }

        return { task, promise };
    }

    _toTaskOptions(t, defaults = {}) {
        const { signal, priority } = defaults;
        if (typeof t === 'function' || typeof t === 'string') return { task: t, signal, priority };
        if (t !== null && typeof t === 'object' && !Array.isArray(t)) {
            return {
                task: t.task,
                args: t.args,
                timeout: t.timeout,
                transfer: t.transfer,
                signal: t.signal ?? signal,
                priority: t.priority ?? priority
            };
        }
        return t; // invalid entry: run() reports the validation error
    }

    /**
     * Normalizes the `coalesce` option: 0 = off, -1 = automatic chunk size,
     * n > 0 = up to n tasks per message, null = invalid.
     */
    _coalesceSize(value) {
        if (value === undefined || value === false) return 0;
        if (value === true) return -1;
        if (Number.isInteger(value) && value > 0) return value;
        return null;
    }

    /**
     * Returns the task's [source, args] if it can travel in a coalesced chunk,
     * or null if it must be dispatched on its own: it sets its own `signal`,
     * `timeout`, `priority` or `transfer`, or is invalid (run() then
     * reports the error).
     */
    _coalescable(t) {
        if (typeof t === 'function') return [this._fnToString(t), undefined];
        if (typeof t === 'string') return [t, undefined];
        if (t === null || typeof t !== 'object' || Array.isArray(t)) return null;
        if (t.signal !== undefined || t.timeout !== undefined || t.priority !== undefined || t.transfer !== undefined) return null;
        const task = t.task;
        if (typeof task !== 'function' && typeof task !== 'string') return null;
        const args = t.args;
        if (args !== undefined && (!Array.isArray(args) || this._validateArgs(args))) return null;
        return [typeof task === 'function' ? this._fnToString(task) : task, args];
    }

    /**
     * Runs `tasks` with many tasks per worker message. Each chunk is one pool
     * task, so it queues, times out (global timeout), aborts (`signal`) and
     * is shut down as a unit. Calls onItem(index, ok, value) once per task;
     * resolves when every task has settled.
     */
    _runCoalesced(tasks, defaults, size, onItem) {
        const signal = defaults.signal;
        const priority = defaults.priority ?? 'normal';
        const pending = [];
        const runSingle = (i, options) => {
            pending.push(this.run(options).then(
                res => onItem(i, true, res),
                err => onItem(i, false, err)
            ));
        };

        // Terminated pool, aborted signal or invalid default priority:
        // run() reports the same error as without coalescing
        if (this.isTerminated || signal?.aborted || !PriorityQueue.isPriority(priority)) {
            for (let i = 0; i < tasks.length; i++) runSingle(i, this._toTaskOptions(tasks[i], defaults));
            return Promise.all(pending);
        }

        const indices = [];
        const entries = [];
        for (let i = 0; i < tasks.length; i++) {
            const entry = this._coalescable(tasks[i]);
            if (entry) {
                indices.push(i);
                entries.push(entry);
            } else {
                runSingle(i, this._toTaskOptions(tasks[i], defaults));
            }
        }

        const chunkSize = size > 0 ? size : Math.min(MAX_AUTO_CHUNK,
            Math.max(1, Math.ceil(entries.length / (this.adaptiveManager.getEffectiveMax() * CHUNKS_PER_WORKER))));

        for (let start = 0; start < entries.length; start += chunkSize) {
            const end = Math.min(start + chunkSize, entries.length);
            // Deduplicate sources: a map-style chunk sends its function once
            const fns = [];
            const fnIndex = new Map();
            const items = new Array(end - start);
            for (let k = start; k < end; k++) {
                const [source, args] = entries[k];
                let idx = fnIndex.get(source);
                if (idx === undefined) {
                    idx = fns.length;
                    fns.push(source);
                    fnIndex.set(source, idx);
                }
                items[k - start] = [idx, args];
            }

            const { task, promise } = this._submit(null, null, this.globalTimeout, signal, { fns, items }, end - start, undefined, priority);
            pending.push(promise.then(
                (results) => {
                    for (let k = start; k < end; k++) {
                        const r = results[k - start];
                        if (r && r.error !== undefined) onItem(indices[k], false, new Error(r.error));
                        else onItem(indices[k], true, r ? r.result : undefined);
                    }
                },
                (err) => {
                    if (task.dispatchFailed) {
                        // Some argument could not be cloned: retry the tasks
                        // one by one so only the offending ones fail
                        const retries = [];
                        for (let k = start; k < end; k++) {
                            const i = indices[k];
                            retries.push(this.run(this._toTaskOptions(tasks[i], defaults)).then(
                                res => onItem(i, true, res),
                                e => onItem(i, false, e)
                            ));
                        }
                        return Promise.all(retries);
                    }
                    for (let k = start; k < end; k++) onItem(indices[k], false, err);
                }
            ));
        }
        return Promise.all(pending);
    }

    async runAll(tasks, options = {}) {
        if (!Array.isArray(tasks)) {
            return Promise.reject(new Error('Tasks must be an array of functions or task configuration objects'));
        }
        const coalesce = this._coalesceSize(options.coalesce);
        if (coalesce === null) {
            return Promise.reject(new TypeError('coalesce must be a boolean or a positive integer'));
        }
        if (coalesce !== 0) {
            const results = new Array(tasks.length);
            await this._runCoalesced(tasks, options, coalesce, (i, ok, value) => {
                results[i] = value;
            });
            return results;
        }
        return Promise.all(tasks.map(async t => {
            try {
                return await this.run(this._toTaskOptions(t, options));
            } catch (err) {
                return err;
            }
        }));
    }

    async batch(tasks, options = {}) {
        if (!Array.isArray(tasks)) return Promise.reject(new Error('Task configurations must be an array'));

        // Validation (as expected by tests - must reject immediately)
        for (const t of tasks) {
            if (typeof t !== 'function' && (!t || (typeof t.task !== 'function' && typeof t.task !== 'string'))) {
                return Promise.reject(new Error('Each task configuration must have a task function'));
            }
        }
        const coalesce = this._coalesceSize(options.coalesce);
        if (coalesce === null) {
            return Promise.reject(new TypeError('coalesce must be a boolean or a positive integer'));
        }

        let completed = 0;
        const total = tasks.length;

        if (coalesce !== 0) {
            // Same result shape and one onProgress call per task; progress
            // arrives in bursts, as each chunk completes.
            const results = new Array(total);
            await this._runCoalesced(tasks, options, coalesce, (index, ok, value) => {
                const name = tasks[index].name || `task-${index}`;
                completed++;
                if (options.onProgress) {
                    options.onProgress({ completed, total, percentage: (completed / total) * 100 });
                }
                results[index] = ok
                    ? { name, result: value, success: true }
                    : { name, success: false, error: value.message };
            });
            this.adaptiveManager.optimizeForBatch(total);
            return results;
        }

        const results = await Promise.all(tasks.map(async (t, index) => {
            const name = t.name || `task-${index}`;
            try {
                const res = await this.run(this._toTaskOptions(t, options));

                completed++;
                if (options.onProgress) {
                    options.onProgress({ completed, total, percentage: (completed / total) * 100 });
                }

                return { name, result: res, success: true };
            } catch (err) {
                completed++;
                if (options.onProgress) {
                    options.onProgress({ completed, total, percentage: (completed / total) * 100 });
                }
                return { name, success: false, error: err.message };
            }
        }));

        // Delegate to AdaptiveManager
        this.adaptiveManager.optimizeForBatch(total);

        return results;
    }

    async retry(taskFn, options = {}) {
        const attempts = options.attempts || 3;
        const delay = options.delay || 0;
        const backoff = options.backoff || 1;
        const { signal, timeout, priority } = options;

        // Attempts after the first would receive detached buffers
        if (options.transfer !== undefined) {
            throw new TypeError('retry() does not support transfer: a retried attempt would receive detached buffers');
        }

        let lastError;

        for (let i = 0; i < attempts; i++) {
            signal?.throwIfAborted();
            try {
                return await this.run({ task: taskFn, signal, timeout, priority });
            } catch (err) {
                // An aborted signal stops retrying; a timeout is retried like any failure
                if (signal?.aborted) throw signal.reason;
                lastError = err;
                if (i < attempts - 1) {
                    const waitTime = delay * Math.pow(backoff, i);
                    if (waitTime > 0) await this._sleep(waitTime, signal);
                }
            }
        }
        throw lastError;
    }

    _sleep(ms, signal) {
        if (!signal) return new Promise(r => setTimeout(r, ms));
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                clearTimeout(timer);
                reject(signal.reason);
            };
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    /**
     * createContext(init, ...initArgs)
     * createContext({ init, args?, dispose? })
     *
     * Registers long-lived state that each worker builds lazily, once, the
     * first time it runs a task of this context. Resolves after the context
     * has been initialized on one worker, so init errors surface here.
     */
    async createContext(init, ...initArgs) {
        if (this.isTerminated) throw new Error('Tasklets instance is terminated');

        let dispose;
        // Options form: createContext({ init, args, dispose })
        if (init !== null && typeof init === 'object' && !Array.isArray(init)) {
            const options = init;
            init = options.init;
            initArgs = options.args ?? [];
            dispose = options.dispose;
            if (!Array.isArray(initArgs)) throw new TypeError('args must be an array');
        }

        if (typeof init !== 'function' && typeof init !== 'string') {
            throw new TypeError('Context init must be a function or a string');
        }
        if (dispose !== undefined && typeof dispose !== 'function' && typeof dispose !== 'string') {
            throw new TypeError('Context dispose must be a function or a string');
        }
        const argError = this._validateArgs(initArgs);
        if (argError) throw argError;

        const record = {
            id: this.nextContextId++,
            init: typeof init === 'function' ? init.toString() : init,
            args: initArgs,
            dispose: typeof dispose === 'function' ? dispose.toString() : dispose,
            closed: false,
            closing: null,
            inFlight: new Set()
        };
        this.contexts.set(record.id, record);

        try {
            // Eager init on one worker; other workers initialize lazily
            await this._runInContext(record, CONTEXT_WARM_UP, []);
        } catch (err) {
            // The worker that failed did not keep any state: nothing to dispose
            record.closed = true;
            this.contexts.delete(record.id);
            for (const workerObj of this.workerPool) workerObj.contexts.delete(record.id);
            throw err;
        }

        return new TaskletsContext(this, record);
    }

    _runInContext(record, taskFn, args) {
        if (record.closed) {
            const err = new Error('Context is closed');
            err.code = 'ERR_CONTEXT_CLOSED';
            return Promise.reject(err);
        }
        const promise = this._run(record, taskFn, args);
        record.inFlight.add(promise);
        const done = () => record.inFlight.delete(promise);
        promise.then(done, done);
        return promise;
    }

    /**
     * Rejects new tasks, waits for the context's submitted tasks to settle,
     * then drops its state (running dispose) on every worker holding it.
     */
    _closeContext(record) {
        if (record.closing) return record.closing;
        record.closed = true;
        record.closing = (async () => {
            await Promise.allSettled([...record.inFlight]);
            this.contexts.delete(record.id);
            if (this.isTerminated) return; // workers are gone, and their state with them

            const disposals = [];
            for (const workerObj of this.workerPool) {
                if (workerObj.contexts.delete(record.id)) {
                    disposals.push(this._disposeOnWorker(workerObj, record));
                }
            }
            const errors = (await Promise.all(disposals)).filter(Boolean);
            if (errors.length > 0) {
                const err = new Error(`Context dispose failed: ${errors[0]}`);
                err.code = 'ERR_CONTEXT_DISPOSE';
                err.errors = errors;
                throw err;
            }
        })();
        return record.closing;
    }

    // Resolves with the dispose error message, or null
    _disposeOnWorker(workerObj, record) {
        return new Promise(resolve => {
            const disposeId = this.nextDisposeId++;
            // An idle worker is unref'd: ref it so a top-level `await ctx.close()`
            // does not let the process exit before dispose(env) has run
            workerObj.pendingDisposals++;
            workerObj.worker.ref();
            const done = (error) => {
                if (--workerObj.pendingDisposals === 0 && !workerObj.busy) workerObj.worker.unref();
                resolve(error);
            };
            this.pendingDisposals.set(disposeId, { worker: workerObj.worker, resolve: done });
            workerObj.worker.postMessage({
                type: 'disposeContext',
                id: record.id,
                dispose: record.dispose,
                disposeId,
                secret: this.workerSecret
            });
        });
    }

    _onContextDisposed(msg) {
        const disposal = this.pendingDisposals.get(msg.disposeId);
        if (!disposal) return;
        this.pendingDisposals.delete(msg.disposeId);
        disposal.resolve(msg.error || null);
    }

    enableAdaptiveMode() {
        if (this.maintenanceInterval) clearInterval(this.maintenanceInterval);
        this.maintenanceInterval = setInterval(() => this._maintenance(), 1000);
        return this;
    }

    setWorkloadType(type) {
        switch (type) {
            case 'cpu': this.idleTimeout = 10000; break;
            case 'io': this.idleTimeout = 2000; break;
            default: this.idleTimeout = 5000;
        }
        return this;
    }

    configure(config = {}) {
        const workersVal = config.maxWorkers ?? config.workers;
        if (workersVal !== undefined) {
            if (workersVal === 'auto') {
                this.maxWorkers = getDefaultParallelism();
            } else {
                const val = parseInt(workersVal, 10);
                if (!isNaN(val)) this.maxWorkers = val;
            }
        }
        if (config.minWorkers !== undefined) {
            const val = parseInt(config.minWorkers, 10);
            if (!isNaN(val) && val >= 0) this.minWorkers = val;
        }
        if (config.prewarm !== undefined) this.prewarm = Boolean(config.prewarm);
        if (config.idleTimeout !== undefined) {
            const val = parseInt(config.idleTimeout, 10);
            if (!isNaN(val)) this.idleTimeout = val;
        }
        if (config.timeout !== undefined) {
            const val = parseInt(config.timeout, 10);
            if (!isNaN(val)) this.globalTimeout = val;
        }
        if (config.logging !== undefined) this.loggingLevel = config.logging;
        if (config.maxMemory !== undefined) {
            if (config.maxMemory < 0 || config.maxMemory > 100) {
                throw new Error('maxMemory must be between 0 and 100');
            }
            this.maxMemory = config.maxMemory;
        }
        if (config.allowedModules !== undefined) this.allowedModules = config.allowedModules;
        if (config.priorityAging !== undefined) this.taskQueue.agingLimit = Tasklets._parseAging(config.priorityAging);
        if (config.workload !== undefined) this.setWorkloadType(config.workload);
        if (config.adaptive === true) this.enableAdaptiveMode();
        if (this.prewarm) this._fillMinWorkers();
        return this;
    }

    getStats() {
        const metrics = this.metricsManager.getSystemMetrics();
        return {
            activeTasks: this.activeTasks.size,
            activeWorkers: this.workerPool.filter(w => w.busy).length,
            totalWorkers: this.workerPool.length,
            queuedTasks: this._queueSize(),
            queuedByPriority: this.taskQueue.sizes(),
            idleWorkers: this.workerPool.filter(w => !w.busy).length,
            throughput: metrics.throughput,
            avgTaskTime: metrics.avgTaskTime,
            totalTasks: this.metricsManager.totalTasks,
            processedTasks: this.metricsManager.processedTasks,
            config: {
                maxWorkers: this.maxWorkers,
                minWorkers: this.minWorkers,
                prewarm: this.prewarm,
                idleTimeout: this.idleTimeout,
                timeout: this.globalTimeout,
                logging: this.loggingLevel,
                maxMemory: this.maxMemory,
                priorityAging: this.taskQueue.agingLimit,
                allowedModules: this.allowedModules
            }
        };
    }

    getHealth() {
        return {
            status: 'healthy',
            workers: this.workerPool.length,
            memoryUsagePercent: getMemoryInfo().usedPercent
        };
    }

    async terminate() {
        this.isTerminated = true;
        clearInterval(this.maintenanceInterval);

        // Reject every running and queued task so no caller is left waiting
        // forever. _settle() also releases each task's timer and abort listener.
        const pending = [...this.activeTasks.values()];
        pending.push(...this.taskQueue.drain());
        this.activeTasks.clear();
        for (const task of pending) {
            const err = new Error('Tasklets instance was shut down before the task completed');
            err.code = 'ERR_TASKLETS_TERMINATED';
            this._settle(task, err);
        }

        // Close every context: terminating the workers frees their state.
        // dispose hooks do not run here; call context.close() first for that.
        for (const record of this.contexts.values()) record.closed = true;
        this.contexts.clear();
        for (const disposal of this.pendingDisposals.values()) disposal.resolve();
        this.pendingDisposals.clear();

        this.metricsManager.destroy();
        await Promise.all(this.workerPool.map(w => w.worker.terminate()));
        this.workerPool = [];
        this.idleWorkers.clear();
    }

    async shutdown() {
        this.emit('shutdown');
        await this.terminate();
    }
}

// The default pool stays lazy: requiring the library must not spawn threads.
// Task used by createContext() to initialize a context eagerly on one worker
const CONTEXT_WARM_UP = '() => undefined';

/**
 * Handle to a worker context, returned by createContext(). Each worker builds
 * its own copy of the context's state (env) the first time it runs one of the
 * context's tasks, and keeps it until close() or until the worker exits.
 */
class TaskletsContext {
    #pool;
    #record;

    constructor(pool, record) {
        this.#pool = pool;
        this.#record = record;
    }

    get id() {
        return this.#record.id;
    }

    get closed() {
        return this.#record.closed;
    }

    /**
     * run(task, ...args)            → task(env, ...args)
     * run({ task, args?, signal?, timeout?, priority?, transfer? })
     */
    run(taskFn, ...args) {
        return this.#pool._runInContext(this.#record, taskFn, args);
    }

    /**
     * Rejects new tasks (code 'ERR_CONTEXT_CLOSED'), lets already submitted
     * tasks finish, then runs dispose(env) and drops the state on each worker.
     */
    close() {
        return this.#pool._closeContext(this.#record);
    }
}

const defaultPool = new Tasklets({ prewarm: false });

// Static API for singleton usage (Ergonomics)
Tasklets.run = defaultPool.run.bind(defaultPool);
Tasklets.runAll = defaultPool.runAll.bind(defaultPool);
Tasklets.batch = defaultPool.batch.bind(defaultPool);
Tasklets.configure = defaultPool.configure.bind(defaultPool);
Tasklets.enableAdaptiveMode = defaultPool.enableAdaptiveMode.bind(defaultPool);
Tasklets.setWorkloadType = defaultPool.setWorkloadType.bind(defaultPool);
Tasklets.retry = defaultPool.retry.bind(defaultPool);
Tasklets.warmup = defaultPool.warmup.bind(defaultPool);
Tasklets.createContext = defaultPool.createContext.bind(defaultPool);
Tasklets.getStats = defaultPool.getStats.bind(defaultPool);
Tasklets.getHealth = defaultPool.getHealth.bind(defaultPool);
Tasklets.terminate = defaultPool.terminate.bind(defaultPool);
Tasklets.shutdown = defaultPool.shutdown.bind(defaultPool);

// Export the class which now also acts as a singleton proxy
module.exports = Tasklets;
module.exports.Tasklets = Tasklets;
module.exports.TaskletsContext = TaskletsContext;