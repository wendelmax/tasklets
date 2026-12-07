import type { TransferableValue } from './index';

/**
 * Marks a task's return value for zero-copy transfer back to the caller.
 * The buffers in `list` become unusable in the worker once the result is sent.
 * Function tasks get this helper as the free identifier `transfer`; MODULE: tasks
 * can require it from '@wendelmax/tasklets/transfer'.
 */
export declare function transfer<V>(value: V, list: TransferableValue[]): V;
