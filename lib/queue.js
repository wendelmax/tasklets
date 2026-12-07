/**
 * Copyright (c) 2025 Jackson Wendel Santos Sá
 * Licensed under the MIT License
 *
 * @file queue.js
 * @brief Priority task queue: O(1) FIFO levels with starvation protection
 */

const PRIORITIES = ['high', 'normal', 'low'];

/**
 * FIFO ring: dequeues by advancing a head offset instead of Array#shift().
 */
class Ring {
    constructor() {
        this.items = [];
        this.head = 0;
    }

    get size() {
        return this.items.length - this.head;
    }

    push(item) {
        this.items.push(item);
    }

    shift() {
        if (this.size === 0) return undefined;
        const item = this.items[this.head];
        this.items[this.head++] = undefined; // release the reference
        if (this.head >= this.items.length) this.clear();
        return item;
    }

    remove(item) {
        const idx = this.items.indexOf(item, this.head);
        if (idx === -1) return false;
        this.items.splice(idx, 1);
        if (this.head >= this.items.length) this.clear();
        return true;
    }

    clear() {
        this.items = [];
        this.head = 0;
    }

    toArray() {
        return this.items.slice(this.head);
    }
}

/**
 * Strict priority (high > normal > low) with aging: a non-empty lower level
 * that has been passed over `agingLimit` times in a row is served next, so
 * low-priority work is delayed but never starved. agingLimit 0 disables aging.
 */
class PriorityQueue {
    constructor({ agingLimit = 10 } = {}) {
        this.agingLimit = agingLimit;
        this.levels = { high: new Ring(), normal: new Ring(), low: new Ring() };
        this.skipped = { normal: 0, low: 0 };
    }

    static isPriority(value) {
        return PRIORITIES.includes(value);
    }

    get size() {
        return this.levels.high.size + this.levels.normal.size + this.levels.low.size;
    }

    sizes() {
        return {
            high: this.levels.high.size,
            normal: this.levels.normal.size,
            low: this.levels.low.size
        };
    }

    push(item, priority = 'normal') {
        this.levels[priority].push(item);
    }

    shift() {
        const level = this._nextLevel();
        if (!level) return undefined;

        // Every lower, non-empty level that was passed over ages by one
        if (level === 'high') {
            if (this.levels.normal.size > 0) this.skipped.normal++;
            if (this.levels.low.size > 0) this.skipped.low++;
        } else if (level === 'normal') {
            this.skipped.normal = 0;
            if (this.levels.low.size > 0) this.skipped.low++;
        } else {
            this.skipped.low = 0;
        }

        return this.levels[level].shift();
    }

    _nextLevel() {
        const { high, normal, low } = this.levels;
        if (this.agingLimit > 0) {
            if (low.size > 0 && this.skipped.low >= this.agingLimit) return 'low';
            if (normal.size > 0 && this.skipped.normal >= this.agingLimit) return 'normal';
        }
        if (high.size > 0) return 'high';
        if (normal.size > 0) return 'normal';
        if (low.size > 0) return 'low';
        return null;
    }

    remove(item, priority) {
        const levels = priority ? [priority] : PRIORITIES;
        for (const level of levels) {
            if (this.levels[level].remove(item)) {
                if (this.levels[level].size === 0 && level !== 'high') this.skipped[level] = 0;
                return true;
            }
        }
        return false;
    }

    /** Removes and returns every queued item, highest priority first. */
    drain() {
        const items = [];
        for (const level of PRIORITIES) {
            items.push(...this.levels[level].toArray());
            this.levels[level].clear();
        }
        this.skipped.normal = 0;
        this.skipped.low = 0;
        return items;
    }
}

module.exports = { PriorityQueue, PRIORITIES };
