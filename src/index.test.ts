import { afterEach, describe, it, expect, expectTypeOf, vi } from 'vitest';
import { agentLoop, agentLoopStream } from './index.js';
import type {
  AgentLoopErrorInfo,
  AgentLoopOptions,
  AgentLoopReason,
  AgentLoopResult,
} from './index.js';

type ToolContext = { messages: string[] };

/**
 * Builds an `updateContext` that "dispatches" a tool for every response, the
 * way a harness runs tool calls between model turns. `writes` records every
 * side effect the tool performs, so tests can assert that none happened after
 * cancellation.
 */
function makeToolDispatcher() {
  const writes: string[] = [];
  const tool = vi.fn((input: string) => {
    writes.push(input);
    return `result:${input}`;
  });
  const updateContext = vi.fn((response: string, ctx: ToolContext): ToolContext => {
    return { messages: [...ctx.messages, response, tool(response)] };
  });
  return { writes, tool, updateContext };
}

describe('agentLoop', () => {
  it('should run until stop condition is met', async () => {
    const llmCaller = vi
      .fn()
      .mockResolvedValueOnce('response1')
      .mockResolvedValueOnce('response2')
      .mockResolvedValueOnce('stop');

    const stopCondition = vi.fn((response) => response === 'stop');

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      initialContext: {},
    });

    expect(result.reason).toBe('stop_condition');
    expect(result.iterations).toBe(3);
    expect(result.lastResponse).toBe('stop');
    expect(llmCaller).toHaveBeenCalledTimes(3);
  });

  it('should stop when max loops is reached', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      maxLoops: 5,
      initialContext: {},
    });

    expect(result.reason).toBe('max_loops');
    expect(result.iterations).toBe(5);
    expect(llmCaller).toHaveBeenCalledTimes(5);
  });

  it('should update context between iterations', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn((_, ctx: { count: number }) => ctx.count >= 3);
    const updateContext = vi.fn((_, ctx: { count: number }) => ({ count: ctx.count + 1 }));

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      updateContext,
      initialContext: { count: 0 },
    });

    expect(result.reason).toBe('stop_condition');
    // Iteration 1: ctx=0 -> response -> stop(0)? No -> update(0) -> ctx=1
    // Iteration 2: ctx=1 -> response -> stop(1)? No -> update(1) -> ctx=2
    // Iteration 3: ctx=2 -> response -> stop(2)? No -> update(2) -> ctx=3
    // Iteration 4: ctx=3 -> response -> stop(3)? Yes -> break
    // Wait, let's trace carefully.
    // 1. call(0), stop(0)? false. update(0) -> 1.
    // 2. call(1), stop(1)? false. update(1) -> 2.
    // 3. call(2), stop(2)? false. update(2) -> 3.
    // 4. call(3), stop(3)? true. return.
    // So 4 iterations.
    expect(result.iterations).toBe(4);
    expect(result.finalContext).toEqual({ count: 3 });
  });

  it('should handle async stop condition and update context', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockResolvedValue(true);
    const updateContext = vi.fn().mockResolvedValue({});

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      updateContext,
      initialContext: {},
    });

    expect(result.reason).toBe('stop_condition');
    expect(result.iterations).toBe(1);
  });

  it('should invoke onStep once per iteration with structured data', async () => {
    const llmCaller = vi.fn().mockResolvedValueOnce('response1').mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');
    const updateContext = vi.fn((_, ctx: { count: number }) => ({ count: ctx.count + 1 }));
    const onStep = vi.fn();

    await agentLoop({
      llmCaller,
      stopCondition,
      updateContext,
      onStep,
      initialContext: { count: 0 },
    });

    expect(onStep).toHaveBeenCalledTimes(2);
    // First iteration: does not stop, context is the initial (pre-update) context.
    expect(onStep).toHaveBeenNthCalledWith(1, {
      iteration: 1,
      response: 'response1',
      context: { count: 0 },
      willStop: false,
    });
    // Second iteration: stop condition met, context reflects the one update.
    expect(onStep).toHaveBeenNthCalledWith(2, {
      iteration: 2,
      response: 'stop',
      context: { count: 1 },
      willStop: true,
    });
  });

  it('should set willStop when max loops is reached', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);
    const onStep = vi.fn();

    await agentLoop({
      llmCaller,
      stopCondition,
      onStep,
      maxLoops: 2,
      initialContext: {},
    });

    expect(onStep).toHaveBeenCalledTimes(2);
    expect(onStep.mock.calls[0][0].willStop).toBe(false);
    expect(onStep.mock.calls[1][0].willStop).toBe(true);
  });

  it('should await an async onStep before continuing', async () => {
    const order: string[] = [];
    const llmCaller = vi.fn(async () => {
      order.push('call');
      return 'stop';
    });
    const stopCondition = vi.fn((response) => response === 'stop');
    const onStep = vi.fn(async () => {
      await Promise.resolve();
      order.push('step');
    });

    await agentLoop({ llmCaller, stopCondition, onStep, initialContext: {} });

    expect(order).toEqual(['call', 'step']);
  });

  it('should not run at all when the signal is already aborted', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);
    const controller = new AbortController();
    controller.abort();

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      initialContext: { count: 0 },
    });

    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(0);
    expect(result.finalContext).toEqual({ count: 0 });
    expect(result.lastResponse).toBeUndefined();
    expect(llmCaller).not.toHaveBeenCalled();
  });

  it('should stop with reason "aborted" when the signal aborts mid-loop', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);
    // Abort during the second iteration's onStep; the loop should detect it
    // before starting any more work (no third llmCaller call).
    const onStep = vi.fn((step) => {
      if (step.iteration === 2) {
        controller.abort();
      }
    });

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      onStep,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(2);
    expect(llmCaller).toHaveBeenCalledTimes(2);
  });

  it('should reflect signal abort in onStep willStop within the same iteration', async () => {
    const controller = new AbortController();
    // Abort during stopCondition of the first iteration, before onStep runs.
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn(() => {
      controller.abort();
      return false;
    });
    const onStep = vi.fn();

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      onStep,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: {},
    });

    // willStop should be true even though the stop condition returned false,
    // because the signal is now aborted and the loop will stop next iteration.
    expect(onStep.mock.calls[0][0].willStop).toBe(true);
    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(1);
  });

  it('should report "aborted" for an already-aborted signal even when maxLoops is 0', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);
    const controller = new AbortController();
    controller.abort();

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      maxLoops: 0,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(0);
    expect(llmCaller).not.toHaveBeenCalled();
  });

  it('should resolve "aborted" when an in-flight llmCaller rejects after abort', async () => {
    const controller = new AbortController();
    // Simulate a caller who forwarded the signal into fetch: the in-flight call
    // rejects with an AbortError once the signal aborts.
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    const stopCondition = vi.fn().mockReturnValue(false);

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(1);
  });

  it('should rethrow llmCaller errors when the signal is not aborted', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockRejectedValue(new Error('network down'));
    const stopCondition = vi.fn().mockReturnValue(false);

    await expect(
      agentLoop({ llmCaller, stopCondition, signal: controller.signal, initialContext: {} }),
    ).rejects.toThrow('network down');
  });

  it('should resolve "aborted" when a forwarded signal rejects with its reason (timeout)', async () => {
    const controller = new AbortController();
    const timeoutReason = new DOMException('The operation timed out', 'TimeoutError');
    // Simulate a forwarded signal: fetch/an SDK rejects with `signal.reason`,
    // which for a timeout/custom abort is not a plain AbortError.
    const llmCaller = vi.fn(async () => {
      controller.abort(timeoutReason);
      throw controller.signal.reason;
    });
    const stopCondition = vi.fn().mockReturnValue(false);

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(1);
  });

  it('should rethrow an unrelated TimeoutError that races with an abort', async () => {
    const controller = new AbortController();
    // The signal aborts with its default reason, but the thrown error is an
    // unrelated provider request timeout (not signal.reason) — it must propagate.
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw new DOMException('request timed out', 'TimeoutError');
    });
    const stopCondition = vi.fn().mockReturnValue(false);

    await expect(
      agentLoop({ llmCaller, stopCondition, signal: controller.signal, initialContext: {} }),
    ).rejects.toThrow('request timed out');
  });

  it('should not mask an undefined rejection when a custom signal has no reason', async () => {
    // A custom (structural) signal aborted without a reason. A real failure that
    // rejects with `undefined` must not be masked by `error === signal.reason`.
    const signal: { aborted: boolean; reason?: unknown } = { aborted: false, reason: undefined };
    const llmCaller = vi.fn(async () => {
      signal.aborted = true;
      throw undefined;
    });
    const stopCondition = vi.fn().mockReturnValue(false);

    await expect(
      agentLoop({ llmCaller, stopCondition, signal, initialContext: {} }),
    ).rejects.toBeUndefined();
  });

  it('should rethrow a null rejection unchanged when the signal is aborted', async () => {
    // `null` is not an AbortError (and not the signal's reason), so it must
    // propagate as-is rather than crash the abort-error check.
    const controller = new AbortController();
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw null;
    });

    await expect(
      agentLoop({ llmCaller, signal: controller.signal, initialContext: {} }),
    ).rejects.toBeNull();
  });

  it('should rethrow a non-abort error even when the signal is aborted', async () => {
    const controller = new AbortController();
    // A real failure that races with an abort must not be masked as 'aborted'.
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw new Error('provider 500');
    });
    const stopCondition = vi.fn().mockReturnValue(false);

    await expect(
      agentLoop({ llmCaller, stopCondition, signal: controller.signal, initialContext: {} }),
    ).rejects.toThrow('provider 500');
  });

  it('should complete normally when a signal is provided but never aborted', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockResolvedValueOnce('response1').mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('stop_condition');
    expect(result.iterations).toBe(2);
  });

  it('should run exactly maxLoops times when stopCondition is omitted', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');

    const result = await agentLoop({
      llmCaller,
      maxLoops: 3,
      initialContext: {},
    });

    expect(result.reason).toBe('max_loops');
    expect(result.iterations).toBe(3);
    expect(llmCaller).toHaveBeenCalledTimes(3);
  });

  it('should default to maxLoops=10 when stopCondition is omitted', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');

    const result = await agentLoop({
      llmCaller,
      initialContext: {},
    });

    expect(result.reason).toBe('max_loops');
    expect(result.iterations).toBe(10);
    expect(llmCaller).toHaveBeenCalledTimes(10);
  });

  it('should set willStop only on the final iteration when stopCondition is omitted', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const onStep = vi.fn();

    await agentLoop({
      llmCaller,
      onStep,
      maxLoops: 3,
      initialContext: {},
    });

    expect(onStep).toHaveBeenCalledTimes(3);
    expect(onStep.mock.calls[0][0].willStop).toBe(false);
    expect(onStep.mock.calls[1][0].willStop).toBe(false);
    expect(onStep.mock.calls[2][0].willStop).toBe(true);
  });

  it('should still honor an abort signal when stopCondition is omitted', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockResolvedValue('response');
    const onStep = vi.fn((step) => {
      if (step.iteration === 2) {
        controller.abort();
      }
    });

    const result = await agentLoop({
      llmCaller,
      onStep,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(result.iterations).toBe(2);
  });

  it('should still update context between iterations when stopCondition is omitted', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const updateContext = vi.fn((_, ctx: { count: number }) => ({ count: ctx.count + 1 }));

    const result = await agentLoop({
      llmCaller,
      updateContext,
      maxLoops: 3,
      initialContext: { count: 0 },
    });

    expect(result.reason).toBe('max_loops');
    expect(result.finalContext).toEqual({ count: 3 });
  });

  it('should reject the loop when llmCaller throws and no onError is provided', async () => {
    const llmCaller = vi.fn().mockRejectedValue(new Error('rate limited'));
    const stopCondition = vi.fn().mockReturnValue(false);

    await expect(agentLoop({ llmCaller, stopCondition, initialContext: {} })).rejects.toThrow(
      'rate limited',
    );
  });

  it('should re-throw the original error when onError returns "throw"', async () => {
    const error = new Error('provider 500');
    const llmCaller = vi.fn().mockRejectedValue(error);
    const onError = vi.fn().mockReturnValue('throw');

    await expect(agentLoop({ llmCaller, onError, maxLoops: 3, initialContext: {} })).rejects.toBe(
      error,
    );
    // onError is consulted once, and the loop does not continue past the failure.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(llmCaller).toHaveBeenCalledTimes(1);
  });

  it('should stop with reason "error" when onError returns "stop"', async () => {
    const llmCaller = vi
      .fn()
      .mockResolvedValueOnce('response1')
      .mockRejectedValueOnce(new Error('network down'));
    const stopCondition = vi.fn().mockReturnValue(false);
    const updateContext = vi.fn((_, ctx: { count: number }) => ({ count: ctx.count + 1 }));
    const onError = vi.fn().mockReturnValue('stop');

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      updateContext,
      onError,
      maxLoops: 5,
      initialContext: { count: 0 },
    });

    expect(result.reason).toBe('error');
    // The first iteration succeeded (context advanced to 1); the second failed.
    expect(result.iterations).toBe(2);
    expect(result.lastResponse).toBe('response1');
    expect(result.finalContext).toEqual({ count: 1 });
  });

  it('should retry llmCaller within the same iteration when onError returns "retry"', async () => {
    const llmCaller = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient 1'))
      .mockRejectedValueOnce(new Error('transient 2'))
      .mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');
    const onError = vi.fn().mockReturnValue('retry');

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      onError,
      maxLoops: 5,
      initialContext: {},
    });

    // Two failures were retried, the third call succeeded and stopped the loop —
    // all within a single iteration (retries don't consume maxLoops turns).
    expect(result.reason).toBe('stop_condition');
    expect(result.iterations).toBe(1);
    expect(llmCaller).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('should pass error, context, iteration, and attempt to onError', async () => {
    const error = new Error('boom');
    const llmCaller = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('ok');
    const stopCondition = vi.fn().mockReturnValue(true);
    // Retry once, then let it succeed.
    const onError = vi.fn().mockReturnValue('retry');

    await agentLoop({
      llmCaller,
      stopCondition,
      onError,
      initialContext: { label: 'ctx' },
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, {
      context: { label: 'ctx' },
      iteration: 1,
      attempt: 1,
    });
  });

  it('should let callers bound retries via info.attempt', async () => {
    const llmCaller = vi.fn().mockRejectedValue(new Error('always fails'));
    // Retry up to 3 attempts, then give up by throwing.
    const onError = vi.fn((_error, { attempt }: { attempt: number }) =>
      attempt < 3 ? 'retry' : 'throw',
    );

    await expect(agentLoop({ llmCaller, onError, initialContext: {} })).rejects.toThrow(
      'always fails',
    );
    // Attempts 1 and 2 retried; attempt 3 threw.
    expect(llmCaller).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it('should await an async onError before acting', async () => {
    const order: string[] = [];
    const llmCaller = vi.fn(async () => {
      order.push('call');
      throw new Error('fail');
    });
    const onError = vi.fn(async () => {
      await Promise.resolve();
      order.push('onError');
      return 'stop' as const;
    });

    const result = await agentLoop({ llmCaller, onError, initialContext: {} });

    expect(result.reason).toBe('error');
    expect(order).toEqual(['call', 'onError']);
  });

  it('should let an abort take precedence over onError', async () => {
    const controller = new AbortController();
    // The signal aborts and the in-flight call rejects with an AbortError.
    // This must resolve as 'aborted' without consulting onError.
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    const onError = vi.fn().mockReturnValue('stop');

    const result = await agentLoop({
      llmCaller,
      onError,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(onError).not.toHaveBeenCalled();
  });

  it('should honor an abort that lands while an async onError is awaited', async () => {
    // A genuine (non-abort) llmCaller failure routes to onError. While the
    // async handler is deciding, the signal aborts. The abort must take
    // precedence over the returned action ('stop' here), resolving 'aborted'
    // rather than reason 'error'.
    const controller = new AbortController();
    const llmCaller = vi.fn().mockRejectedValue(new Error('network down'));
    const onError = vi.fn(async () => {
      controller.abort();
      await Promise.resolve();
      return 'stop' as const;
    });

    const result = await agentLoop({
      llmCaller,
      onError,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
  });

  it('should honor an abort during async onError even when it returns "throw"', async () => {
    const controller = new AbortController();
    const error = new Error('provider 500');
    const llmCaller = vi.fn().mockRejectedValue(error);
    const onError = vi.fn(async () => {
      controller.abort();
      await Promise.resolve();
      return 'throw' as const;
    });

    // The abort outranks 'throw': the loop resolves 'aborted' instead of
    // rejecting with the original error.
    const result = await agentLoop({
      llmCaller,
      onError,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
  });

  it('should honor a transition abort when onError itself throws', async () => {
    // onError rejects (rather than returning an action) while the caller
    // cancels mid-handler. The abort takes precedence over the handler's throw.
    const controller = new AbortController();
    const llmCaller = vi.fn().mockRejectedValue(new Error('network down'));
    const onError = vi.fn(async () => {
      controller.abort();
      await Promise.resolve();
      throw new Error('handler blew up');
    });

    const result = await agentLoop({
      llmCaller,
      onError,
      signal: controller.signal,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
  });

  it("should propagate onError's own throw when the signal is not aborted", async () => {
    const llmCaller = vi.fn().mockRejectedValue(new Error('network down'));
    const handlerError = new Error('handler blew up');
    const onError = vi.fn(() => {
      throw handlerError;
    });

    await expect(agentLoop({ llmCaller, onError, initialContext: {} })).rejects.toBe(handlerError);
  });

  it('should still validate the onError action when the signal was already aborted', async () => {
    // The signal aborts during llmCaller, but the provider throws its own
    // (non-abort) error. A mis-typed action must still surface as a TypeError,
    // not be masked as 'aborted' by the already-aborted signal.
    const controller = new AbortController();
    const original = new Error('provider 500');
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw original;
    });
    const onError = vi.fn(() => 'stpo' as unknown as 'throw');

    await expect(
      agentLoop({ llmCaller, onError, signal: controller.signal, initialContext: {} }),
    ).rejects.toThrow(TypeError);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('should still propagate a genuine error on "throw" when the signal was already aborted', async () => {
    // A genuine error that merely raced with an earlier abort is routed to
    // onError; returning 'throw' propagates the original error rather than
    // masking it as 'aborted' (consistent with the no-onError behavior).
    const controller = new AbortController();
    const original = new Error('provider 500');
    const llmCaller = vi.fn(async () => {
      controller.abort();
      throw original;
    });
    const onError = vi.fn().mockReturnValue('throw');

    await expect(
      agentLoop({ llmCaller, onError, signal: controller.signal, initialContext: {} }),
    ).rejects.toBe(original);
  });

  it('should throw a clear TypeError when onError returns an invalid action', async () => {
    const original = new Error('provider 500');
    const llmCaller = vi.fn().mockRejectedValue(original);
    // A misconfigured/mis-typed handler returns an unrecognized action.
    const onError = vi.fn(() => 'stpo' as unknown as 'throw');

    await expect(agentLoop({ llmCaller, onError, initialContext: {} })).rejects.toThrow(TypeError);

    // The original failure is preserved as the TypeError's `cause`.
    await agentLoop({ llmCaller, onError, initialContext: {} }).catch((err: unknown) => {
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toBe(
        "onError must return 'retry', 'stop', or 'throw'; received stpo",
      );
      expect((err as { cause?: unknown }).cause).toBe(original);
    });
  });

  it('should not route stopCondition errors through onError', async () => {
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn(() => {
      throw new Error('bad predicate');
    });
    const onError = vi.fn().mockReturnValue('stop');

    await expect(
      agentLoop({ llmCaller, stopCondition, onError, initialContext: {} }),
    ).rejects.toThrow('bad predicate');
    // onError only absorbs llmCaller failures, not programming errors elsewhere.
    expect(onError).not.toHaveBeenCalled();
  });

  it('should always report a numeric durationMs', async () => {
    const llmCaller = vi.fn().mockResolvedValue('stop');
    const stopCondition = vi.fn((response) => response === 'stop');

    const result = await agentLoop({ llmCaller, stopCondition, initialContext: {} });

    expect(typeof result.durationMs).toBe('number');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('should measure durationMs from start to settle', async () => {
    // Deterministic timing: startTime reads 1000, the settling read returns 1500.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(1500);
    try {
      const llmCaller = vi.fn().mockResolvedValue('stop');
      const stopCondition = vi.fn((response) => response === 'stop');

      const result = await agentLoop({ llmCaller, stopCondition, initialContext: {} });

      expect(result.durationMs).toBe(500);
    } finally {
      // Restore even if an assertion throws, so the spy can't leak into later tests.
      nowSpy.mockRestore();
    }
  });

  it('should omit history entirely unless collectHistory is set', async () => {
    const llmCaller = vi.fn().mockResolvedValue('stop');
    const stopCondition = vi.fn((response) => response === 'stop');

    const result = await agentLoop({ llmCaller, stopCondition, initialContext: {} });

    expect(result.history).toBeUndefined();
    expect('history' in result).toBe(false);
  });

  it('should collect every response in order (including the stopping one) when enabled', async () => {
    const llmCaller = vi
      .fn()
      .mockResolvedValueOnce('a')
      .mockResolvedValueOnce('b')
      .mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      collectHistory: true,
      initialContext: {},
    });

    expect(result.reason).toBe('stop_condition');
    // The terminal 'stop' response is included, unlike finalContext.
    expect(result.history).toEqual(['a', 'b', 'stop']);
  });

  it('should collect the full history when the loop hits maxLoops', async () => {
    const llmCaller = vi.fn().mockResolvedValueOnce('r1').mockResolvedValueOnce('r2');
    const stopCondition = vi.fn().mockReturnValue(false);

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      collectHistory: true,
      maxLoops: 2,
      initialContext: {},
    });

    expect(result.reason).toBe('max_loops');
    expect(result.history).toEqual(['r1', 'r2']);
  });

  it('should include only completed responses in history when aborted', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);
    // Abort during the second iteration; the third never records a response.
    const onStep = vi.fn((step) => {
      if (step.iteration === 2) {
        controller.abort();
      }
    });

    const result = await agentLoop({
      llmCaller,
      stopCondition,
      onStep,
      collectHistory: true,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: {},
    });

    expect(result.reason).toBe('aborted');
    expect(result.history).toEqual(['response', 'response']);
  });

  describe('cancellation before updateContext', () => {
    it('should not run updateContext or dispatch tools when onStep aborts', async () => {
      const controller = new AbortController();
      const { writes, tool, updateContext } = makeToolDispatcher();
      const llmCaller = vi.fn().mockResolvedValue('call_tool');
      const onStep = vi.fn(() => controller.abort());

      const result = await agentLoop({
        llmCaller,
        updateContext,
        onStep,
        signal: controller.signal,
        maxLoops: 10,
        initialContext: { messages: [] },
      });

      expect(updateContext).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(llmCaller).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        reason: 'aborted',
        iterations: 1,
        lastResponse: 'call_tool',
        finalContext: { messages: [] },
      });
    });

    it('should honor an abort that lands while an async onStep is awaited', async () => {
      const controller = new AbortController();
      const { writes, updateContext } = makeToolDispatcher();
      const llmCaller = vi.fn().mockResolvedValue('call_tool');
      const onStep = vi.fn(async () => {
        await Promise.resolve();
        controller.abort();
      });

      const result = await agentLoop({
        llmCaller,
        updateContext,
        onStep,
        signal: controller.signal,
        initialContext: { messages: [] },
      });

      expect(updateContext).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(result.reason).toBe('aborted');
      expect(result.iterations).toBe(1);
    });

    it('should not run updateContext when the abort lands during stopCondition', async () => {
      const controller = new AbortController();
      const { writes, updateContext } = makeToolDispatcher();
      const llmCaller = vi.fn().mockResolvedValue('call_tool');
      const stopCondition = vi.fn(async () => {
        controller.abort();
        return false;
      });

      const result = await agentLoop({
        llmCaller,
        stopCondition,
        updateContext,
        signal: controller.signal,
        initialContext: { messages: [] },
      });

      expect(updateContext).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(result.reason).toBe('aborted');
      expect(result.finalContext).toEqual({ messages: [] });
    });

    it('should not run updateContext when llmCaller ignores the signal and resolves after an abort', async () => {
      const controller = new AbortController();
      const { writes, updateContext } = makeToolDispatcher();
      // A caller that did not forward the signal: the response still arrives.
      const llmCaller = vi.fn(async () => {
        controller.abort();
        return 'call_tool';
      });
      const stopCondition = vi.fn().mockReturnValue(false);
      const onStep = vi.fn();

      const result = await agentLoop({
        llmCaller,
        stopCondition,
        updateContext,
        onStep,
        collectHistory: true,
        signal: controller.signal,
        initialContext: { messages: [] },
      });

      // The response that arrived is still observed and reported...
      expect(stopCondition).toHaveBeenCalledTimes(1);
      expect(onStep).toHaveBeenCalledTimes(1);
      expect(onStep.mock.calls[0][0]).toMatchObject({ response: 'call_tool', willStop: true });
      expect(result.lastResponse).toBe('call_tool');
      expect(result.history).toEqual(['call_tool']);
      // ...but no new work starts from it.
      expect(updateContext).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(result.reason).toBe('aborted');
      expect(result.finalContext).toEqual({ messages: [] });
    });

    it('should report "aborted", not "max_loops", when onStep aborts on the last allowed iteration', async () => {
      const controller = new AbortController();
      const { writes, updateContext } = makeToolDispatcher();
      const llmCaller = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');
      const onStep = vi.fn((step) => {
        if (step.iteration === 2) {
          controller.abort();
        }
      });

      const result = await agentLoop({
        llmCaller,
        updateContext,
        onStep,
        signal: controller.signal,
        maxLoops: 2,
        initialContext: { messages: [] },
      });

      // Only the first iteration's tool ran; the last iteration's was skipped.
      expect(updateContext).toHaveBeenCalledTimes(1);
      expect(writes).toEqual(['first']);
      expect(onStep.mock.calls[1][0].willStop).toBe(true);
      expect(result).toMatchObject({
        reason: 'aborted',
        iterations: 2,
        lastResponse: 'second',
        finalContext: { messages: ['first', 'result:first'] },
      });
    });

    it('should report "max_loops" on the last allowed iteration when the signal is never aborted', async () => {
      const controller = new AbortController();
      const { writes, updateContext } = makeToolDispatcher();
      const llmCaller = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');

      const result = await agentLoop({
        llmCaller,
        updateContext,
        signal: controller.signal,
        maxLoops: 2,
        initialContext: { messages: [] },
      });

      // Unchanged behavior: updateContext still runs on the final iteration.
      expect(writes).toEqual(['first', 'second']);
      expect(result.reason).toBe('max_loops');
      expect(result.iterations).toBe(2);
    });

    it('should let a satisfied stop condition outrank an abort in the same iteration', async () => {
      const controller = new AbortController();
      const { writes, updateContext } = makeToolDispatcher();
      const llmCaller = vi.fn().mockResolvedValue('done');
      const stopCondition = vi.fn().mockReturnValue(true);
      const onStep = vi.fn(() => controller.abort());

      const result = await agentLoop({
        llmCaller,
        stopCondition,
        updateContext,
        onStep,
        signal: controller.signal,
        initialContext: { messages: [] },
      });

      expect(updateContext).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(result.reason).toBe('stop_condition');
      expect(result.lastResponse).toBe('done');
    });

    it('should report "aborted" when the signal aborts during the final updateContext', async () => {
      const controller = new AbortController();
      const writes: string[] = [];
      const llmCaller = vi.fn().mockResolvedValue('call_tool');
      // Already-running work: the loop can't interrupt it, so it completes.
      const updateContext = vi.fn(async (response: string, ctx: ToolContext) => {
        controller.abort();
        writes.push(response);
        return { messages: [...ctx.messages, response] };
      });

      const result = await agentLoop({
        llmCaller,
        updateContext,
        signal: controller.signal,
        maxLoops: 1,
        initialContext: { messages: [] },
      });

      expect(writes).toEqual(['call_tool']);
      expect(result).toMatchObject({
        reason: 'aborted',
        iterations: 1,
        finalContext: { messages: ['call_tool'] },
      });
    });

    it('should not call llmCaller again when the signal aborts during a non-final updateContext', async () => {
      const controller = new AbortController();
      const llmCaller = vi.fn().mockResolvedValue('call_tool');
      const updateContext = vi.fn(async (response: string, ctx: ToolContext) => {
        controller.abort();
        return { messages: [...ctx.messages, response] };
      });

      const result = await agentLoop({
        llmCaller,
        updateContext,
        signal: controller.signal,
        maxLoops: 3,
        initialContext: { messages: [] },
      });

      expect(llmCaller).toHaveBeenCalledTimes(1);
      expect(updateContext).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        reason: 'aborted',
        iterations: 1,
        finalContext: { messages: ['call_tool'] },
      });
    });

    it('should not retry llmCaller when onError returns "retry" after the signal already aborted', async () => {
      // The signal aborts during llmCaller, but the provider throws a genuine
      // (non-abort) error, so onError still runs. Its 'retry' must not start
      // another model call.
      const controller = new AbortController();
      const llmCaller = vi.fn(async () => {
        controller.abort();
        throw new Error('provider 500');
      });
      const onError = vi.fn((): 'retry' => 'retry');

      const result = await agentLoop({
        llmCaller,
        onError,
        signal: controller.signal,
        initialContext: {},
      });

      expect(llmCaller).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(result.reason).toBe('aborted');
      expect(result.iterations).toBe(1);
      expect(result.lastResponse).toBeUndefined();
    });
  });
});

describe('agentLoop budgets', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Replaces `Date.now()` with a manual clock starting at 1000 ms. */
  function useManualClock() {
    const clock = { now: 1000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    return clock;
  }

  describe('defaults (backward compatibility)', () => {
    it('should keep retries unbounded when no budget is set', async () => {
      let calls = 0;
      const llmCaller = vi.fn(async () => {
        calls++;
        if (calls <= 25) {
          throw new Error('transient');
        }
        return 'stop';
      });
      const onError = vi.fn((): 'retry' => 'retry');

      const result = await agentLoop({
        llmCaller,
        stopCondition: (r) => r === 'stop',
        onError,
        initialContext: {},
      });

      expect(llmCaller).toHaveBeenCalledTimes(26);
      expect(result.reason).toBe('stop_condition');
      expect(result.iterations).toBe(1);
    });

    it('should keep running until maxLoops when no budget is set', async () => {
      const llmCaller = vi.fn().mockResolvedValue('r');

      const result = await agentLoop({ llmCaller, maxLoops: 12, initialContext: {} });

      expect(llmCaller).toHaveBeenCalledTimes(12);
      expect(result.reason).toBe('max_loops');
    });
  });

  describe('maxModelAttempts', () => {
    it('should stop retrying once the attempt budget is spent', async () => {
      const llmCaller = vi.fn().mockRejectedValue(new Error('provider 500'));
      // The handler would retry forever; the budget is the hard cap.
      const onError = vi.fn((): 'retry' => 'retry');

      const result = await agentLoop({
        llmCaller,
        onError,
        maxModelAttempts: 3,
        initialContext: { n: 0 },
      });

      expect(llmCaller).toHaveBeenCalledTimes(3);
      // onError still sees every failure, including the last one.
      expect(onError).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({
        reason: 'max_model_attempts',
        iterations: 1,
        lastResponse: undefined,
        finalContext: { n: 0 },
      });
    });

    it('should count attempts across iterations, unlike info.attempt', async () => {
      const llmCaller = vi
        .fn()
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockResolvedValueOnce('a')
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValue('never');
      const seen: Array<[number, number]> = [];
      const onError = (_error: unknown, info: AgentLoopErrorInfo<string[]>): 'retry' => {
        seen.push([info.iteration, info.attempt]);
        return 'retry';
      };
      const updateContext = vi.fn((r: string, ctx: string[]) => [...ctx, r]);

      const result = await agentLoop({
        llmCaller,
        onError,
        updateContext,
        maxModelAttempts: 3,
        maxLoops: 10,
        initialContext: [] as string[],
      });

      // Each failure was attempt 1 of its own iteration, yet the run-level
      // budget of 3 calls is spent after the second failure.
      expect(seen).toEqual([
        [1, 1],
        [2, 1],
      ]);
      expect(llmCaller).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({
        reason: 'max_model_attempts',
        iterations: 2,
        lastResponse: 'a',
        finalContext: ['a'],
      });
    });

    it('should bound iterations independently of maxLoops and process the last allowed response', async () => {
      const llmCaller = vi
        .fn()
        .mockResolvedValueOnce('r1')
        .mockResolvedValueOnce('r2')
        .mockResolvedValueOnce('r3');
      const stopCondition = vi.fn().mockReturnValue(false);
      const onStep = vi.fn();
      const updateContext = vi.fn((r: string, ctx: string[]) => [...ctx, r]);

      const result = await agentLoop({
        llmCaller,
        stopCondition,
        onStep,
        updateContext,
        maxModelAttempts: 3,
        maxLoops: 10,
        initialContext: [] as string[],
      });

      expect(llmCaller).toHaveBeenCalledTimes(3);
      // The third (last allowed) response goes through the whole iteration.
      expect(stopCondition).toHaveBeenCalledTimes(3);
      expect(onStep).toHaveBeenCalledTimes(3);
      expect(onStep.mock.calls[2][0].willStop).toBe(false);
      expect(result).toMatchObject({
        reason: 'max_model_attempts',
        iterations: 3,
        lastResponse: 'r3',
        finalContext: ['r1', 'r2', 'r3'],
      });
    });

    it('should report "max_loops" when maxLoops is reached on the last allowed attempt', async () => {
      const llmCaller = vi.fn().mockResolvedValue('r');

      const result = await agentLoop({
        llmCaller,
        maxModelAttempts: 3,
        maxLoops: 3,
        initialContext: {},
      });

      expect(llmCaller).toHaveBeenCalledTimes(3);
      expect(result.reason).toBe('max_loops');
    });

    it('should allow exactly maxModelAttempts calls', async () => {
      const llmCaller = vi
        .fn()
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValueOnce('stop');

      const result = await agentLoop({
        llmCaller,
        stopCondition: (r) => r === 'stop',
        onError: (): 'retry' => 'retry',
        maxModelAttempts: 2,
        initialContext: {},
      });

      // The retry that brings the total to the budget is still allowed.
      expect(llmCaller).toHaveBeenCalledTimes(2);
      expect(result.reason).toBe('stop_condition');
    });

    it('should start no call when maxModelAttempts is 0', async () => {
      const llmCaller = vi.fn().mockResolvedValue('r');

      const result = await agentLoop({ llmCaller, maxModelAttempts: 0, initialContext: {} });

      expect(llmCaller).not.toHaveBeenCalled();
      expect(result).toMatchObject({ reason: 'max_model_attempts', iterations: 0 });
    });

    it('should still honor "stop" and "throw" from onError when the budget is spent', async () => {
      const original = new Error('provider 500');
      const llmCaller = vi.fn().mockRejectedValue(original);

      const stopped = await agentLoop({
        llmCaller,
        onError: (): 'stop' => 'stop',
        maxModelAttempts: 1,
        initialContext: {},
      });
      expect(stopped.reason).toBe('error');

      await expect(
        agentLoop({
          llmCaller,
          onError: (): 'throw' => 'throw',
          maxModelAttempts: 1,
          initialContext: {},
        }),
      ).rejects.toBe(original);
    });
  });

  describe('maxDurationMs', () => {
    it('should not start a retry once the time budget has elapsed', async () => {
      const clock = useManualClock();
      // Each failing call takes 60 ms.
      const llmCaller = vi.fn(async () => {
        clock.now += 60;
        throw new Error('slow failure');
      });
      const onError = vi.fn((): 'retry' => 'retry');

      const result = await agentLoop({
        llmCaller,
        onError,
        maxDurationMs: 100,
        initialContext: {},
      });

      // t=0: call 1 (fails at 60). t=60 < 100: retry (fails at 120).
      // t=120 >= 100: the next retry is not started.
      expect(llmCaller).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ reason: 'max_duration', iterations: 1, durationMs: 120 });
    });

    it('should stop exactly when elapsed time reaches maxDurationMs', async () => {
      const clock = useManualClock();
      const llmCaller = vi.fn(async () => {
        clock.now += 50;
        return 'r';
      });

      const result = await agentLoop({
        llmCaller,
        maxDurationMs: 100,
        maxLoops: 10,
        initialContext: {},
      });

      // Iteration 2 starts at 50 ms (< 100); iteration 3 would start at
      // exactly 100 ms, which is no longer within the budget.
      expect(llmCaller).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ reason: 'max_duration', iterations: 2 });
    });

    it('should still start a call 1 ms before the budget elapses', async () => {
      const clock = useManualClock();
      const llmCaller = vi.fn(async () => {
        clock.now += 99;
        return 'r';
      });

      const result = await agentLoop({
        llmCaller,
        maxDurationMs: 100,
        maxLoops: 10,
        initialContext: {},
      });

      // Iteration 2 starts at 99 ms (< 100); iteration 3 at 198 ms does not.
      expect(llmCaller).toHaveBeenCalledTimes(2);
      expect(result.reason).toBe('max_duration');
    });

    it('should let an in-flight call finish and process its response before stopping', async () => {
      const clock = useManualClock();
      // A caller that ignores time: the call overruns the budget but completes.
      const llmCaller = vi.fn(async () => {
        clock.now += 500;
        return 'late';
      });
      const stopCondition = vi.fn().mockReturnValue(false);
      const onStep = vi.fn();
      const updateContext = vi.fn((r: string, ctx: string[]) => [...ctx, r]);

      const result = await agentLoop({
        llmCaller,
        stopCondition,
        onStep,
        updateContext,
        maxDurationMs: 100,
        maxLoops: 10,
        initialContext: [] as string[],
      });

      expect(stopCondition).toHaveBeenCalledTimes(1);
      expect(onStep).toHaveBeenCalledTimes(1);
      expect(updateContext).toHaveBeenCalledTimes(1);
      expect(llmCaller).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        reason: 'max_duration',
        iterations: 1,
        lastResponse: 'late',
        finalContext: ['late'],
      });
    });

    it('should start no call when maxDurationMs is 0', async () => {
      useManualClock();
      const llmCaller = vi.fn().mockResolvedValue('r');

      const result = await agentLoop({ llmCaller, maxDurationMs: 0, initialContext: {} });

      expect(llmCaller).not.toHaveBeenCalled();
      expect(result).toMatchObject({ reason: 'max_duration', iterations: 0 });
    });

    it('should report "aborted" when a forwarded timeout signal cuts off the in-flight call', async () => {
      // Honoring cancellation: the caller pairs the budget with a signal and
      // forwards it, so the in-flight call rejects with the signal's reason.
      const controller = new AbortController();
      const timeout = new DOMException('The operation timed out.', 'TimeoutError');
      const llmCaller = vi.fn(async () => {
        controller.abort(timeout);
        throw timeout;
      });
      const updateContext = vi.fn();

      const result = await agentLoop({
        llmCaller,
        updateContext,
        signal: controller.signal,
        maxDurationMs: 60_000,
        initialContext: {},
      });

      expect(result.reason).toBe('aborted');
      expect(updateContext).not.toHaveBeenCalled();
    });
  });

  describe('precedence', () => {
    it('should report "aborted" over an exhausted budget', async () => {
      const clock = useManualClock();
      const controller = new AbortController();
      const llmCaller = vi.fn(async () => {
        clock.now += 1000;
        return 'r';
      });
      // Abort after the response; the budgets are exhausted by then too.
      const onStep = vi.fn(() => controller.abort());

      const result = await agentLoop({
        llmCaller,
        onStep,
        signal: controller.signal,
        maxDurationMs: 10,
        maxModelAttempts: 1,
        initialContext: {},
      });

      expect(result.reason).toBe('aborted');
    });

    it('should report "aborted" over an exhausted budget when a retry is requested', async () => {
      // The signal aborts during llmCaller, but a genuine (non-abort) error
      // still reaches onError, which asks for a retry.
      const controller = new AbortController();
      const llmCaller = vi.fn(async () => {
        controller.abort();
        throw new Error('provider 500');
      });

      const result = await agentLoop({
        llmCaller,
        onError: (): 'retry' => 'retry',
        signal: controller.signal,
        maxModelAttempts: 1,
        initialContext: {},
      });

      expect(llmCaller).toHaveBeenCalledTimes(1);
      expect(result.reason).toBe('aborted');
    });

    it('should report "max_duration" over "max_model_attempts" when both are exhausted', async () => {
      const clock = useManualClock();
      const llmCaller = vi.fn(async () => {
        clock.now += 1000;
        return 'r';
      });

      const result = await agentLoop({
        llmCaller,
        maxDurationMs: 10,
        maxModelAttempts: 1,
        maxLoops: 5,
        initialContext: {},
      });

      expect(result.reason).toBe('max_duration');
    });

    it('should report "stop_condition" when the stop condition is met after a budget is exhausted', async () => {
      const clock = useManualClock();
      const llmCaller = vi.fn(async () => {
        clock.now += 1000;
        return 'done';
      });

      const result = await agentLoop({
        llmCaller,
        stopCondition: () => true,
        maxDurationMs: 10,
        maxModelAttempts: 1,
        initialContext: {},
      });

      expect(result.reason).toBe('stop_condition');
    });

    it('should report "max_loops" when the last allowed iteration overruns the time budget', async () => {
      const clock = useManualClock();
      const llmCaller = vi.fn(async () => {
        clock.now += 1000;
        return 'r';
      });

      const result = await agentLoop({
        llmCaller,
        maxDurationMs: 10,
        maxLoops: 1,
        initialContext: {},
      });

      expect(result.reason).toBe('max_loops');
    });
  });

  describe('types', () => {
    it('should keep the narrow reason union when no signal, onError or budget is passed', () => {
      const narrow = agentLoop({ llmCaller: async () => 'r', initialContext: {} });
      expectTypeOf(narrow)
        .resolves.toHaveProperty('reason')
        .toEqualTypeOf<'stop_condition' | 'max_loops'>();
    });

    it('should keep the pre-budget union for signal/onError calls without a budget', () => {
      const withHandlers = agentLoop({
        llmCaller: async () => 'r',
        onError: (): 'stop' => 'stop',
        signal: new AbortController().signal,
        initialContext: {},
      });
      expectTypeOf(withHandlers)
        .resolves.toHaveProperty('reason')
        .toEqualTypeOf<'stop_condition' | 'max_loops' | 'aborted' | 'error'>();
    });

    it('should widen to the full union when a budget is passed or options are pre-typed', () => {
      const withBudget = agentLoop({
        llmCaller: async () => 'r',
        maxModelAttempts: 3,
        initialContext: {},
      });
      expectTypeOf(withBudget).resolves.toHaveProperty('reason').toEqualTypeOf<AgentLoopReason>();

      const options: AgentLoopOptions<string, object> = {
        llmCaller: async () => 'r',
        initialContext: {},
      };
      expectTypeOf(agentLoop(options))
        .resolves.toHaveProperty('reason')
        .toEqualTypeOf<AgentLoopReason>();
    });
  });
});

describe('agentLoopStream', () => {
  it('should yield one step per iteration with structured data', async () => {
    const llmCaller = vi.fn().mockResolvedValueOnce('response1').mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');
    const updateContext = vi.fn((_, ctx: { count: number }) => ({ count: ctx.count + 1 }));

    const steps = [];
    for await (const step of agentLoopStream({
      llmCaller,
      stopCondition,
      updateContext,
      initialContext: { count: 0 },
    })) {
      steps.push(step);
    }

    expect(steps).toEqual([
      { iteration: 1, response: 'response1', context: { count: 0 }, willStop: false },
      { iteration: 2, response: 'stop', context: { count: 1 }, willStop: true },
    ]);
  });

  it('should return the final AgentLoopResult after the last step', async () => {
    const llmCaller = vi.fn().mockResolvedValueOnce('a').mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');

    const stream = agentLoopStream({
      llmCaller,
      stopCondition,
      collectHistory: true,
      initialContext: {},
    });

    const yielded = [];
    let next = await stream.next();
    while (!next.done) {
      yielded.push(next.value);
      next = await stream.next();
    }

    // The last step is yielded before the generator returns the result.
    expect(yielded.map((s) => s.response)).toEqual(['a', 'stop']);
    expect(next.value).toMatchObject({
      reason: 'stop_condition',
      iterations: 2,
      lastResponse: 'stop',
      history: ['a', 'stop'],
    });
    expect(typeof next.value.durationMs).toBe('number');
  });

  it('should still invoke onStep for each yielded step', async () => {
    const llmCaller = vi.fn().mockResolvedValueOnce('r1').mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');
    const onStep = vi.fn();

    const streamed = [];
    for await (const step of agentLoopStream({
      llmCaller,
      stopCondition,
      onStep,
      initialContext: {},
    })) {
      streamed.push(step.response);
    }

    expect(streamed).toEqual(['r1', 'stop']);
    expect(onStep).toHaveBeenCalledTimes(2);
    // onStep runs before the step is yielded, on the same object.
    expect(onStep.mock.calls[0][0]).toMatchObject({ iteration: 1, response: 'r1' });
  });

  it('should stop streaming and return "aborted" when the signal aborts', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);

    const stream = agentLoopStream({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: {},
    });

    const responses = [];
    let next = await stream.next();
    while (!next.done) {
      responses.push(next.value.response);
      if (next.value.iteration === 2) {
        controller.abort();
      }
      next = await stream.next();
    }

    expect(responses).toEqual(['response', 'response']);
    expect(next.value.reason).toBe('aborted');
    expect(next.value.iterations).toBe(2);
  });

  it('should route llmCaller failures through onError while streaming', async () => {
    const llmCaller = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce('stop');
    const stopCondition = vi.fn((response) => response === 'stop');
    const onError = vi.fn().mockReturnValue('retry');

    const steps = [];
    for await (const step of agentLoopStream({
      llmCaller,
      stopCondition,
      onError,
      initialContext: {},
    })) {
      steps.push(step.response);
    }

    // The retry happens within iteration 1, so only the successful response is
    // yielded as a step.
    expect(steps).toEqual(['stop']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(llmCaller).toHaveBeenCalledTimes(2);
  });

  it('should refresh willStop on the yielded step when onStep aborts the signal', async () => {
    const controller = new AbortController();
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);
    // onStep aborts on the first step — after willStop was computed as false.
    const onStep = vi.fn((step) => {
      if (step.iteration === 1) {
        controller.abort();
      }
    });

    const stream = agentLoopStream({
      llmCaller,
      stopCondition,
      onStep,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: {},
    });

    const first = await stream.next();
    // The yielded step reflects the late abort even though onStep saw it as
    // false when it ran.
    expect(first.value).toMatchObject({ iteration: 1, willStop: true });

    const second = await stream.next();
    expect(second.done).toBe(true);
    expect(second.value.reason).toBe('aborted');
  });

  it('should not run updateContext when the consumer aborts while holding a yielded step', async () => {
    const controller = new AbortController();
    const { writes, tool, updateContext } = makeToolDispatcher();
    const llmCaller = vi.fn().mockResolvedValue('call_tool');

    const stream = agentLoopStream({
      llmCaller,
      updateContext,
      signal: controller.signal,
      maxLoops: 10,
      initialContext: { messages: [] },
    });

    const first = await stream.next();
    expect(first.value).toMatchObject({ iteration: 1, response: 'call_tool', willStop: false });
    // The consumer cancels while it holds the step (e.g. a UI "Stop" click).
    controller.abort();

    const second = await stream.next();
    expect(second.done).toBe(true);
    expect(second.value).toMatchObject({
      reason: 'aborted',
      iterations: 1,
      lastResponse: 'call_tool',
      finalContext: { messages: [] },
    });
    expect(updateContext).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(llmCaller).toHaveBeenCalledTimes(1);
  });

  it('should return "aborted", not "max_loops", when the consumer aborts on the last yielded step', async () => {
    const controller = new AbortController();
    const { writes, updateContext } = makeToolDispatcher();
    const llmCaller = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');

    const stream = agentLoopStream({
      llmCaller,
      updateContext,
      signal: controller.signal,
      maxLoops: 2,
      initialContext: { messages: [] },
    });

    const steps = [];
    let next = await stream.next();
    while (!next.done) {
      steps.push(next.value);
      if (next.value.iteration === 2) {
        controller.abort();
      }
      next = await stream.next();
    }

    expect(steps.map((s) => s.willStop)).toEqual([false, true]);
    expect(writes).toEqual(['first']);
    expect(next.value).toMatchObject({
      reason: 'aborted',
      iterations: 2,
      lastResponse: 'second',
      finalContext: { messages: ['first', 'result:first'] },
    });
  });

  it('should return "max_model_attempts" without yielding a step for the call it did not start', async () => {
    const llmCaller = vi.fn().mockResolvedValue('r');

    const stream = agentLoopStream({
      llmCaller,
      maxModelAttempts: 2,
      maxLoops: 10,
      initialContext: {},
    });

    const steps = [];
    let next = await stream.next();
    while (!next.done) {
      steps.push(next.value);
      next = await stream.next();
    }

    expect(steps.map((s) => s.iteration)).toEqual([1, 2]);
    expect(next.value).toMatchObject({ reason: 'max_model_attempts', iterations: 2 });
  });

  it('should not yield any step when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const llmCaller = vi.fn().mockResolvedValue('response');
    const stopCondition = vi.fn().mockReturnValue(false);

    const stream = agentLoopStream({
      llmCaller,
      stopCondition,
      signal: controller.signal,
      initialContext: {},
    });

    const first = await stream.next();
    expect(first.done).toBe(true);
    expect(first.value).toMatchObject({ reason: 'aborted', iterations: 0 });
    expect(llmCaller).not.toHaveBeenCalled();
  });
});

describe('onSettled', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Result = AgentLoopResult<string, object, AgentLoopReason>;

  /**
   * Drives `agentLoopStream` with an ordinary `for await` (never reading the
   * generator's return value) and records steps and settlement in order.
   */
  async function runWithForAwait(options: AgentLoopOptions<string, object>) {
    const events: string[] = [];
    const settled: Result[] = [];
    for await (const step of agentLoopStream({
      ...options,
      onSettled: (result) => {
        events.push(`settled:${result.reason}`);
        settled.push(result);
      },
    })) {
      events.push(`step:${step.iteration}`);
    }
    events.push('loop exited');
    return { events, settled };
  }

  const outcomes: Array<{
    name: string;
    make: () => AgentLoopOptions<string, object>;
    reason: AgentLoopReason;
    events: string[];
  }> = [
    {
      name: 'stop condition',
      make: () => ({
        llmCaller: vi.fn().mockResolvedValueOnce('a').mockResolvedValueOnce('stop'),
        stopCondition: (r) => r === 'stop',
        initialContext: {},
      }),
      reason: 'stop_condition',
      events: ['step:1', 'step:2', 'settled:stop_condition', 'loop exited'],
    },
    {
      name: 'max loops',
      make: () => ({ llmCaller: async () => 'r', maxLoops: 2, initialContext: {} }),
      reason: 'max_loops',
      events: ['step:1', 'step:2', 'settled:max_loops', 'loop exited'],
    },
    {
      name: 'zero steps with maxLoops 0',
      make: () => ({ llmCaller: async () => 'r', maxLoops: 0, initialContext: {} }),
      reason: 'max_loops',
      events: ['settled:max_loops', 'loop exited'],
    },
    {
      name: 'abort before any step',
      make: () => {
        const controller = new AbortController();
        controller.abort();
        return { llmCaller: async () => 'r', signal: controller.signal, initialContext: {} };
      },
      reason: 'aborted',
      events: ['settled:aborted', 'loop exited'],
    },
    {
      name: 'abort after a step',
      make: () => {
        const controller = new AbortController();
        return {
          llmCaller: async () => 'r',
          onStep: () => controller.abort(),
          signal: controller.signal,
          initialContext: {},
        };
      },
      reason: 'aborted',
      events: ['step:1', 'settled:aborted', 'loop exited'],
    },
    {
      name: 'abort that rejects the in-flight call',
      make: () => {
        const controller = new AbortController();
        return {
          llmCaller: async () => {
            controller.abort();
            throw new DOMException('Aborted', 'AbortError');
          },
          signal: controller.signal,
          initialContext: {},
        };
      },
      reason: 'aborted',
      events: ['settled:aborted', 'loop exited'],
    },
    {
      name: 'handled model failure (onError "stop")',
      make: () => ({
        llmCaller: async () => {
          throw new Error('provider 500');
        },
        onError: (): 'stop' => 'stop',
        initialContext: {},
      }),
      reason: 'error',
      events: ['settled:error', 'loop exited'],
    },
    {
      name: 'model-attempt budget',
      make: () => ({
        llmCaller: async () => 'r',
        maxModelAttempts: 1,
        maxLoops: 5,
        initialContext: {},
      }),
      reason: 'max_model_attempts',
      events: ['step:1', 'settled:max_model_attempts', 'loop exited'],
    },
    {
      name: 'model-attempt budget with zero steps',
      make: () => ({ llmCaller: async () => 'r', maxModelAttempts: 0, initialContext: {} }),
      reason: 'max_model_attempts',
      events: ['settled:max_model_attempts', 'loop exited'],
    },
    {
      name: 'time budget',
      make: () => ({
        llmCaller: async () => {
          throw new Error('transient');
        },
        onError: (): 'retry' => 'retry',
        maxDurationMs: 0,
        initialContext: {},
      }),
      reason: 'max_duration',
      events: ['settled:max_duration', 'loop exited'],
    },
  ];

  it.each(outcomes)(
    'should notify a for-await consumer exactly once on $name',
    async ({ make, reason, events: expected }) => {
      const { events, settled } = await runWithForAwait(make());

      expect(settled).toHaveLength(1);
      expect(settled[0].reason).toBe(reason);
      // The notification arrives after the last step and before the loop exits.
      expect(events).toEqual(expected);
    },
  );

  it('should pass the same result object the generator returns', async () => {
    let seen: Result | undefined;
    const stream = agentLoopStream({
      llmCaller: async () => 'r',
      maxLoops: 1,
      collectHistory: true,
      onSettled: (result) => {
        seen = result;
      },
      initialContext: {},
    });

    let next = await stream.next();
    while (!next.done) {
      next = await stream.next();
    }

    expect(seen).toBe(next.value);
    expect(seen).toMatchObject({ reason: 'max_loops', iterations: 1, history: ['r'] });
  });

  it('should be called once by agentLoop with the resolved result', async () => {
    const onSettled = vi.fn();

    const result = await agentLoop({
      llmCaller: async () => 'stop',
      stopCondition: () => true,
      onSettled,
      initialContext: {},
    });

    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(result);
  });

  it('should await an async onSettled before the loop resolves', async () => {
    const order: string[] = [];

    await agentLoop({
      llmCaller: async () => 'r',
      maxLoops: 1,
      onSettled: async () => {
        await Promise.resolve();
        order.push('onSettled done');
      },
      initialContext: {},
    });
    order.push('agentLoop resolved');

    expect(order).toEqual(['onSettled done', 'agentLoop resolved']);
  });

  it('should not be called when a for-await consumer breaks out early', async () => {
    const onSettled = vi.fn();
    const llmCaller = vi.fn().mockResolvedValue('r');

    for await (const step of agentLoopStream({
      llmCaller,
      maxLoops: 5,
      onSettled,
      initialContext: {},
    })) {
      if (step.iteration === 2) {
        break;
      }
    }

    expect(llmCaller).toHaveBeenCalledTimes(2);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('should not be called when the consumer breaks on the final (willStop) step', async () => {
    // The run only settles on the next `next()` call, which never happens.
    const onSettled = vi.fn();

    for await (const step of agentLoopStream({
      llmCaller: async () => 'stop',
      stopCondition: () => true,
      onSettled,
      initialContext: {},
    })) {
      if (step.willStop) {
        break;
      }
    }

    expect(onSettled).not.toHaveBeenCalled();
  });

  it('should not be called when the iterator is closed with return()', async () => {
    const onSettled = vi.fn();
    const stream = agentLoopStream({
      llmCaller: async () => 'r',
      maxLoops: 5,
      onSettled,
      initialContext: {},
    });

    await stream.next();
    const closed = await stream.return(undefined as never);

    expect(closed.done).toBe(true);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('should not be called when the run rejects', async () => {
    const onSettled = vi.fn();
    const failure = new Error('provider 500');

    await expect(
      agentLoop({
        llmCaller: async () => {
          throw failure;
        },
        onSettled,
        initialContext: {},
      }),
    ).rejects.toBe(failure);

    expect(onSettled).not.toHaveBeenCalled();
  });

  it('should propagate an error thrown by onSettled', async () => {
    const boom = new Error('onSettled failed');
    const onSettled = vi.fn(() => {
      throw boom;
    });

    await expect(
      agentLoop({ llmCaller: async () => 'r', maxLoops: 1, onSettled, initialContext: {} }),
    ).rejects.toBe(boom);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('should leave yielded steps unchanged', async () => {
    const options = {
      llmCaller: vi.fn().mockResolvedValueOnce('a').mockResolvedValueOnce('stop'),
      stopCondition: (r: string) => r === 'stop',
      initialContext: { n: 0 },
    };

    const steps = [];
    for await (const step of agentLoopStream({ ...options, onSettled: () => {} })) {
      steps.push(step);
    }

    expect(steps).toEqual([
      { iteration: 1, response: 'a', context: { n: 0 }, willStop: false },
      { iteration: 2, response: 'stop', context: { n: 0 }, willStop: true },
    ]);
  });
});
