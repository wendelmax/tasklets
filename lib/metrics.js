/**
 * Copyright (c) 2025 Jackson Wendel Santos Sá
 * Licensed under the MIT License
 *
 * @file metrics.js
 * @brief Performance metric tracking for Tasklets
 */

const { getMemoryInfo } = require('./system');

class MetricsManager {
    constructor() {
        this.totalTasks = 0;
        this.processedTasks = 0;
        this.totalExecutionTime = 0;
        this.startTime = Date.now();

        // Ring buffer for rolling average (last 100 tasks)
        this.executionTimes = new Array(100);
        this.windowSize = 100;
        this.windowHead = 0;
        this.windowCount = 0;

        // Throughput tracking (last 1 second)
        this.lastProcessedCount = 0;
        this.throughput = 0;
        this.throughputInterval = setInterval(() => this._calculateThroughput(), 1000);
        if (this.throughputInterval && typeof this.throughputInterval.unref === 'function') {
            this.throughputInterval.unref();
        }
    }

    recordTaskStart(count = 1) {
        this.totalTasks += count;
    }

    /**
     * @param {number} duration Duration of the pool task, in ms
     * @param {number} count Tasks it carried (> 1 for a coalesced chunk); the
     *   rolling average records the per-task share of the duration
     */
    recordTaskEnd(duration, count = 1) {
        this.processedTasks += count;
        this.totalExecutionTime += duration;

        this.executionTimes[this.windowHead] = duration / count;
        this.windowHead = (this.windowHead + 1) % this.windowSize;
        if (this.windowCount < this.windowSize) this.windowCount++;
    }

    _calculateThroughput() {
        const currentCount = this.processedTasks;
        this.throughput = currentCount - this.lastProcessedCount;
        this.lastProcessedCount = currentCount;
    }

    getAverageExecutionTime() {
        if (this.windowCount === 0) return 0;
        let sum = 0;
        const len = this.windowCount;
        const arr = this.executionTimes;
        for (let i = 0; i < len; i++) sum += arr[i];
        return sum / len;
    }

    getSystemMetrics() {
        const memoryUsagePercent = getMemoryInfo().usedPercent;

        return {
            memoryUsagePercent,
            uptime: Math.floor((Date.now() - this.startTime) / 1000),
            throughput: this.throughput,
            avgTaskTime: this.getAverageExecutionTime()
        };
    }

    destroy() {
        clearInterval(this.throughputInterval);
    }
}

module.exports = MetricsManager;
