import { vi } from 'vitest';

import { EventEmitter, SafeEventEmitter } from './index';

interface TestEvents {
  ping: (value: number) => void;
}

/**
 * captures the callbacks SafeEventEmitter hands to queueMicrotask, so the re-thrown listener
 * error can be asserted instead of surfacing as an unhandled error of the test run
 */
function captureMicrotasks() {
  const tasks: VoidFunction[] = [];
  const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((task) => {
    tasks.push(task);
  });
  return { tasks, restore: () => spy.mockRestore() };
}

describe('EventEmitter', () => {
  it('lets a listener exception propagate out of emit()', () => {
    const emitter = new EventEmitter<TestEvents>();
    const error = new Error('listener failure');
    emitter.on('ping', () => {
      throw error;
    });

    expect(() => emitter.emit('ping', 1)).toThrow(error);
  });
});

describe('SafeEventEmitter', () => {
  let microtasks: ReturnType<typeof captureMicrotasks>;

  beforeEach(() => {
    microtasks = captureMicrotasks();
  });

  afterEach(() => {
    microtasks.restore();
  });

  it('does not let a single listener exception escape emit()', () => {
    const emitter = new SafeEventEmitter<TestEvents>();
    emitter.on('ping', () => {
      throw new Error('listener failure');
    });

    expect(emitter.emit('ping', 1)).toBe(true);
  });

  it('still calls the remaining listeners after one has thrown', () => {
    const emitter = new SafeEventEmitter<TestEvents>();
    const before = vi.fn();
    const after = vi.fn();
    emitter.on('ping', before);
    emitter.on('ping', () => {
      throw new Error('listener failure');
    });
    emitter.on('ping', after);

    expect(emitter.emit('ping', 7)).toBe(true);

    expect(before).toHaveBeenCalledWith(7);
    expect(after).toHaveBeenCalledWith(7);
  });

  it('re-throws each listener error in a microtask', () => {
    const emitter = new SafeEventEmitter<TestEvents>();
    const first = new Error('first');
    const second = new Error('second');
    emitter.on('ping', () => {
      throw first;
    });
    emitter.on('ping', () => {
      throw second;
    });

    emitter.emit('ping', 1);

    expect(microtasks.tasks).toHaveLength(2);
    expect(microtasks.tasks[0]).toThrow(first);
    expect(microtasks.tasks[1]).toThrow(second);
  });

  it('does not schedule anything when no listener throws', () => {
    const emitter = new SafeEventEmitter<TestEvents>();
    emitter.on('ping', () => undefined);

    emitter.emit('ping', 1);

    expect(microtasks.tasks).toHaveLength(0);
  });

  it('removes a once listener even if it throws', () => {
    const emitter = new SafeEventEmitter<TestEvents>();
    const listener = vi.fn(() => {
      throw new Error('listener failure');
    });
    emitter.once('ping', listener);

    emitter.emit('ping', 1);
    emitter.emit('ping', 2);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(emitter.listenerCount('ping')).toBe(0);
  });

  it('returns false when nobody listens', () => {
    const emitter = new SafeEventEmitter<TestEvents>();

    expect(emitter.emit('ping', 1)).toBe(false);
  });
});
