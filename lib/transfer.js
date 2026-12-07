/**
 * Copyright (c) 2025 Jackson Wendel Santos Sá
 * Licensed under the MIT License
 *
 * @file transfer.js
 * @brief Zero-copy transfer helpers shared by the main thread and workers
 */

const { types } = require('util');
const { isMarkedAsUntransferable } = require('worker_threads');

// Brands the object returned by transfer(); never exposed to users.
const kTransfer = Symbol('tasklets.transfer');

/**
 * Normalizes a transfer list into the ArrayBuffers handed to postMessage().
 * Accepts ArrayBuffers and ArrayBuffer views (TypedArray, DataView, Buffer);
 * a view is replaced by its underlying buffer. Duplicates are removed.
 * Throws a TypeError for anything that cannot be transferred safely.
 */
function normalizeTransferList(list) {
    if (!Array.isArray(list)) {
        throw new TypeError('transfer must be an array of ArrayBuffers or ArrayBuffer views');
    }
    const buffers = new Set();
    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        let buffer;
        if (types.isArrayBuffer(item)) {
            buffer = item;
        } else if (ArrayBuffer.isView(item)) {
            buffer = item.buffer;
            if (types.isArrayBuffer(buffer) && (item.byteOffset !== 0 || item.byteLength !== buffer.byteLength)) {
                throw new TypeError(
                    `transfer[${i}] is a view over part of a larger ArrayBuffer (for example a small Buffer ` +
                    'from Node\'s internal pool, created by Buffer.from() or Buffer.allocUnsafe()). Transferring ' +
                    'it would detach unrelated data sharing that buffer. Use Buffer.alloc() or copy the data ' +
                    'into a standalone ArrayBuffer.'
                );
            }
        } else {
            buffer = item;
        }

        if (types.isSharedArrayBuffer(buffer)) {
            throw new TypeError(
                `transfer[${i}] is a SharedArrayBuffer, which is already shared with workers without copying. ` +
                'Pass it in args and leave it out of transfer.'
            );
        }
        if (!types.isArrayBuffer(buffer)) {
            throw new TypeError(
                `transfer[${i}] is not transferable. Only ArrayBuffers and ArrayBuffer views ` +
                '(TypedArray, DataView, Buffer) can be transferred.'
            );
        }
        if (buffer.detached) {
            throw new TypeError(`transfer[${i}] is detached (it was already transferred)`);
        }
        if (isMarkedAsUntransferable(buffer)) {
            throw new TypeError(
                `transfer[${i}] is backed by an ArrayBuffer marked as untransferable (such as Node's Buffer pool). ` +
                'Use Buffer.alloc() or copy the data into a standalone ArrayBuffer.'
            );
        }
        buffers.add(buffer);
    }
    return [...buffers];
}

/**
 * Marks a task's return value for zero-copy transfer back to the caller.
 * `list` holds the ArrayBuffers (or views) inside `value` to transfer; they
 * become unusable in the worker once the result is sent.
 */
function transfer(value, list) {
    return { [kTransfer]: true, value, list };
}

/**
 * Returns { value, list } if `result` came from transfer(), otherwise null.
 */
function unwrapTransfer(result) {
    if (result !== null && typeof result === 'object' && result[kTransfer] === true) {
        return { value: result.value, list: result.list };
    }
    return null;
}

module.exports = { transfer, normalizeTransferList, unwrapTransfer };
