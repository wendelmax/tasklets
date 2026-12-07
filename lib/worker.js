/**
 * Copyright (c) 2025 Jackson Wendel Santos Sá
 * Licensed under the MIT License
 *
 * @file worker.js
 * @brief Worker thread implementation for tasklets
 */

const { parentPort, workerData } = require('worker_threads');
const { transfer, normalizeTransferList, unwrapTransfer } = require('./transfer');

// Compiled task functions, keyed by source. new Function() closures only see
// globals, so reusing a compiled function is equivalent to recompiling it.
// Bounded: once full, the oldest entry is evicted on insert.
const FN_CACHE_LIMIT = 256;
const fnCache = new Map();

function compileTask(source) {
  let fn = fnCache.get(source);
  if (fn === undefined) {
    // Wrap in parentheses to ensure it's treated as an expression.
    // `transfer` is injected so task code can call transfer(value, list).
    fn = new Function('transfer', `return (${source})`)(transfer);
    if (fnCache.size >= FN_CACHE_LIMIT) {
      fnCache.delete(fnCache.keys().next().value);
    }
    fnCache.set(source, fn);
  }
  return fn;
}

// Deserialize function if it's a string
// Note: This relies on the function being self-contained or using require()
function resolveTask(task) {
  if (typeof task !== 'string') {
    throw new Error('Task must be a stringified function');
  }
  if (task.startsWith('MODULE:')) {
    const modulePath = task.substring(7); // Remove 'MODULE:'

    // Enforce allowedModules if provided
    const allowedModules = workerData && workerData.allowedModules;
    if (allowedModules && Array.isArray(allowedModules)) {
      if (!allowedModules.includes(modulePath)) {
        throw new Error(`Module loading denied: ${modulePath} not in allowlist`);
      }
    }

    return require(modulePath);
  }
  return compileTask(task);
}

/**
 * Runs one task. Returns { result, transferList }: a result wrapped by
 * transfer(value, list) carries the buffers to send without copying.
 * getEnv, for context tasks, supplies the env passed as first argument.
 */
async function execute(task, args, getEnv) {
  const taskFn = resolveTask(task);
  const callArgs = args || [];
  let result = getEnv
    ? await taskFn(await getEnv(), ...callArgs)
    : await taskFn(...callArgs);

  let transferList;
  const wrapped = unwrapTransfer(result);
  if (wrapped) {
    result = wrapped.value;
    transferList = normalizeTransferList(wrapped.list);
  }

  // Explicitly reject BigInt and Symbol for return values (required for some legacy tests)
  if (typeof result === 'bigint' || typeof result === 'symbol') {
    throw new Error(`Serialization of ${typeof result} is explicitly disabled in this environment`);
  }
  return { result, transferList };
}

function errorEntry(error) {
  return {
    error: (error && error.message) ? error.message : String(error),
    stack: (error && error.stack) ? error.stack : null
  };
}

/**
 * Runs a coalesced chunk: every item sequentially, in order. A failing item
 * records its error in its own slot and does not affect the others.
 */
async function executeBatch(batch) {
  if (!batch || !Array.isArray(batch.fns) || !Array.isArray(batch.items)) {
    throw new Error('Invalid batch payload');
  }
  const results = new Array(batch.items.length);
  const transfers = new Set(); // buffers returned via transfer() by any item
  for (let i = 0; i < batch.items.length; i++) {
    const [fnIndex, args] = batch.items[i];
    try {
      const { result, transferList } = await execute(batch.fns[fnIndex], args);
      results[i] = { result };
      if (transferList) for (const buffer of transferList) transfers.add(buffer);
    } catch (error) {
      results[i] = errorEntry(error);
    }
  }
  return { results, transferList: transfers.size > 0 ? [...transfers] : undefined };
}

function postBatchResults(taskId, { results, transferList }) {
  try {
    parentPort.postMessage({ taskId, results }, transferList);
  } catch (serializeError) {
    // Fail only the items whose results cannot be cloned; the rest survive
    for (let i = 0; i < results.length; i++) {
      if (!('result' in results[i])) continue;
      try {
        structuredClone(results[i].result);
      } catch (err) {
        results[i] = { error: `Serialization error: ${err.message}`, stack: null };
      }
    }
    parentPort.postMessage({ taskId, results });
  }
}

if (parentPort) {
  // Extract the secret token from workerData for authentication
  const expectedSecret = workerData && workerData.secret;

  if (!expectedSecret) {
    throw new Error('Worker initialized without authentication secret');
  }

  // Worker contexts initialized in this thread: context id -> env
  const contexts = new Map();

  const contextError = (kind, contextId, message) => {
    const error = new Error(message);
    error.contextError = kind;
    error.contextId = contextId;
    return error;
  };

  // Returns the env of a context, running its init on first use in this
  // worker. A module may export the init function or the env value itself.
  // A failed init is not cached, so the next task retries it.
  const getContextEnv = async (context) => {
    if (contexts.has(context.id)) return contexts.get(context.id);
    if (context.init === undefined) {
      throw contextError('missing', context.id, `Context ${context.id} is not initialized in this worker`);
    }
    let env;
    try {
      const init = resolveTask(context.init);
      env = typeof init === 'function' ? await init(...(context.args || [])) : init;
    } catch (error) {
      const reason = (error && error.message) ? error.message : String(error);
      throw contextError('init', context.id, `Context initialization failed: ${reason}`);
    }
    contexts.set(context.id, env);
    return env;
  };

  // Drops a context's env from this worker, running its dispose hook if any
  const disposeContext = async (message) => {
    let error = null;
    try {
      const initialized = contexts.has(message.id);
      const env = contexts.get(message.id);
      contexts.delete(message.id);
      if (initialized && message.dispose !== undefined) {
        const dispose = resolveTask(message.dispose);
        if (typeof dispose !== 'function') {
          throw new Error('Context dispose must be a function');
        }
        await dispose(env);
      }
    } catch (e) {
      error = (e && e.message) ? e.message : String(e);
    }
    parentPort.postMessage({ type: 'contextDisposed', disposeId: message.disposeId, error });
  };

  parentPort.on('message', async (message) => {
    try {
      // Validate authentication secret
      if (!message || message.secret !== expectedSecret) {
        throw new Error('Authentication failed: invalid or missing secret');
      }

      // Coalesced chunk: { batch: { fns: [source...], items: [[fnIndex, args]...] } }
      if (message.batch) {
        postBatchResults(message.taskId, await executeBatch(message.batch));
        return;
      }

      if (message.type === 'disposeContext') {
        await disposeContext(message);
        return;
      }

      if (!message.task) {
        throw new Error('No task provided');
      }

      // Execute task (context tasks receive the context env first)
      const context = message.context;
      const { result, transferList } = await execute(message.task, message.args,
        context ? () => getContextEnv(context) : undefined);

      // Post result back
      try {
        parentPort.postMessage({
          taskId: message.taskId,
          result: result,
          error: null
        }, transferList);
      } catch (serializeError) {
        // Handle serialization errors (e.g., DataCloneError for BigInt or Symbol)
        parentPort.postMessage({
          taskId: message.taskId,
          result: null,
          error: `Serialization error: ${serializeError.message}`
        });
      }

    } catch (error) {
      const reply = {
        taskId: message ? message.taskId : null,
        result: null,
        ...errorEntry(error)
      };
      if (error && error.contextError) {
        reply.contextError = error.contextError;
        reply.contextId = error.contextId;
      }
      try {
        parentPort.postMessage(reply);
      } catch (e) {
        // Absolute fallback if even the error object can't be sent
        parentPort.postMessage({
          taskId: message ? message.taskId : null,
          result: null,
          error: "Critical worker error"
        });
      }
    }
  });
}
