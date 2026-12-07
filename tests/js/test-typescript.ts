/**
 * TypeScript compatibility test for the modular Tasklets library
 * 
 * This file tests:
 * - Import/export compatibility
 * - Type definitions
 * - API method signatures
 * - Configuration options
 */

import tasklets, {
  Tasklets
} from '../../lib/index';
import type {
  TaskletsConfig,
  TaskletStats,
  TaskletsContext
} from '../../lib/index';

// Test basic imports and types
console.log('TypeScript imports working correctly');

// Test configuration types
const config: TaskletsConfig = {
  maxWorkers: 'auto',
  timeout: 30000,
  logging: 'info',
  maxMemory: 80
};

// Test API methods with proper typing
async function testTypeScriptAPI() {
  console.log('Testing TypeScript API compatibility...');

  // Test configuration
  tasklets.configure(config);
  console.log('Configuration working');

  // Test basic task execution
  const result = await tasklets.run(() => {
    return 'TypeScript task completed';
  }, { timeout: 5000 });
  console.log('Basic task execution:', result);

  // Test zero-copy transfer option
  const payload = new Uint8Array(16).fill(1);
  const transferred = await tasklets.run<number>({
    task: (bytes: Uint8Array) => bytes.length,
    args: [payload],
    transfer: [payload]
  });
  console.log('Transfer working:', transferred);

  // Test runAll with proper typing
  const results = await tasklets.runAll([
    () => 'Task 1',
    () => 'Task 2',
    () => 'Task 3'
  ]);
  console.log('runAll working:', results);

  // Test coalesced runAll (many small tasks per worker message)
  const coalesced: number[] = await tasklets.runAll<number>([1, 2, 3].map(n => ({ task: (x: number) => x * 2, args: [n] })), { coalesce: true });
  const chunked = await tasklets.batch([() => 1, () => 2], { coalesce: 2 });
  console.log('Coalesced runAll/batch working:', coalesced, chunked.length);

  // Test batch processing
  const batchResults = await tasklets.batch([
    { name: 'test-task', task: () => 'Hello from TypeScript!' }
  ], {
    onProgress: (progress: any) => {
      console.log(`Progress: ${progress.percentage}%`);
    }
  });
  console.log('Batch processing working:', batchResults);

  // Test retry functionality
  const retryResult = await tasklets.retry(() => {
    return 'Retry task completed';
  }, { attempts: 3, delay: 1000 });
  console.log('Retry functionality working:', retryResult);

  // Test worker contexts
  const ctx: TaskletsContext<{ base: number }> = await tasklets.createContext((base: number) => ({ base }), 40);
  const ctxResult: number = await ctx.run((env, n: number) => env.base + n, 2);
  const ctxOptionsResult = await ctx.run<number>({ task: (env) => env.base, timeout: 1000 });
  await ctx.close();
  // Type-checked only (not called): the module path does not exist
  const makeModuleContext = (): Promise<TaskletsContext> =>
    tasklets.createContext({ init: 'MODULE:/abs/path/init.js', dispose: (env: any) => env.close() });
  console.log('Worker contexts working:', ctxResult, ctxOptionsResult, typeof makeModuleContext);

  // Test statistics
  const stats: TaskletStats = tasklets.getStats();
  console.log('Statistics working:', {
    maxWorkers: stats.config.maxWorkers,
    activeTasks: stats.activeTasks
  });

  // Test health monitoring
  const health = tasklets.getHealth();
  console.log('Health monitoring working:', {
    status: health.status,
    workers: health.workers,
    memory: health.memoryUsagePercent
  });

  // Test automation features
  tasklets.enableAdaptiveMode();
  console.log('Adaptive mode working');

  // Test workload optimization
  tasklets.setWorkloadType('cpu');
  console.log('Workload optimization working');

  // Test shutdown
  await tasklets.shutdown();
  console.log('Shutdown working');

  console.log('All TypeScript API tests passed!');
}

// Test class instantiation
function testClassInstantiation() {
  console.log('Testing class instantiation...');

  const taskletsInstance = new Tasklets();

  // Test instance methods
  taskletsInstance.configure(config);
  console.log('Class instantiation working');

  return taskletsInstance;
}

// Run all tests
async function runAllTests() {
  try {
    console.log('Starting TypeScript compatibility tests...\n');

    // Test class instantiation
    testClassInstantiation();
    console.log('');

    // Test main API
    await testTypeScriptAPI();
    console.log('');

    console.log('All TypeScript compatibility tests completed successfully!');

  } catch (error) {
    console.error('TypeScript compatibility test failed:', error);
    process.exit(1);
  }
}

// Run tests if this file is executed directly
if (require.main === module) {
  runAllTests();
} 