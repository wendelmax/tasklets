/**
 * Copyright (c) 2025 Jackson Wendel Santos Sá
 * Licensed under the MIT License
 *
 * @file system.js
 * @brief Container-aware system resource probes (memory and CPU)
 */

const os = require('os');

/**
 * Returns memory figures that respect process-level limits such as cgroups
 * (Docker, Kubernetes, systemd). os.totalmem()/os.freemem() report host-wide
 * values and would hide the real ceiling inside a container.
 *
 * @returns {{ total: number, free: number, usedPercent: number, freePercent: number }}
 */
function getMemoryInfo() {
    const hostTotal = os.totalmem();
    // 0 or a huge sentinel (e.g. 2^64) means "no constraint"
    const constrained = process.constrainedMemory();
    const total = constrained > 0 && constrained < hostTotal ? constrained : hostTotal;
    const free = Math.max(0, Math.min(process.availableMemory(), total));
    const freePercent = total > 0 ? (free / total) * 100 : 100;

    return {
        total,
        free,
        usedPercent: 100 - freePercent,
        freePercent
    };
}

/**
 * Default worker count. os.availableParallelism() always returns >= 1 and
 * honours CPU affinity, unlike os.cpus().length which can be 0 on some
 * platforms and ignores affinity masks.
 *
 * @returns {number}
 */
function getDefaultParallelism() {
    return os.availableParallelism();
}

module.exports = { getMemoryInfo, getDefaultParallelism };
