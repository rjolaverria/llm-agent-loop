/**
 * A single iteration of the agent loop, passed to the `onStep` callback.
 */
export interface AgentLoopStep<TResponse, TContext> {
  /**
   * The 1-based index of the current iteration.
   */
  iteration: number;

  /**
   * The response returned by `llmCaller` during this iteration.
   */
  response: TResponse;

  /**
   * The context that produced this response (before `updateContext` runs).
   *
   * This is the live context reference, not a snapshot. If your `updateContext`
   * mutates the context in place (rather than returning a new object), a
   * retained `context` may reflect later changes. Copy it inside `onStep` if you
   * need a stable snapshot.
   */
  context: TContext;

  /**
   * Whether the loop will stop after this iteration — because the stop
   * condition was met, `maxLoops` has been reached, or the `AbortSignal`
   * has been aborted. An abort during `onStep` is reflected before the step
   * is yielded; an abort that lands after the step was yielded can't update it,
   * but the loop still stops before `updateContext`.
   */
  willStop: boolean;
}

/**
 * Minimal structural subset of `AbortSignal` used by the loop.
 *
 * Declared structurally (rather than referencing the ambient DOM `AbortSignal`)
 * so the published type declarations don't require the DOM lib or `@types/node`.
 * A real `AbortSignal` from any runtime satisfies this interface.
 */
export interface AgentLoopAbortSignal {
  /** Whether the signal has been aborted. */
  readonly aborted: boolean;
  /** The abort reason, if any (used to recognize forwarded aborts). */
  readonly reason?: unknown;
}

/**
 * What the loop should do after `llmCaller` throws and `onError` has run.
 * - `'retry'`: call `llmCaller` again with the same context (same iteration).
 * - `'stop'`: stop the loop gracefully and resolve with `reason: 'error'`.
 * - `'throw'`: re-throw the original error, rejecting the loop's promise.
 */
export type AgentLoopErrorAction = 'retry' | 'stop' | 'throw';

/**
 * Details about a failed `llmCaller` call, passed to `onError`.
 */
export interface AgentLoopErrorInfo<TContext> {
  /**
   * The context passed to the `llmCaller` call that threw.
   */
  context: TContext;

  /**
   * The 1-based index of the iteration whose `llmCaller` threw.
   */
  iteration: number;

  /**
   * The 1-based attempt number within this iteration. Starts at 1 and
   * increments each time `onError` returns `'retry'`, so callers can bound
   * retries without tracking their own counter (e.g.
   * `(err, { attempt }) => (attempt < 3 ? 'retry' : 'throw')`).
   */
  attempt: number;
}

/**
 * Options for the agent loop.
 */
export interface AgentLoopOptions<TResponse, TContext> {
  /**
   * The function that calls the LLM.
   * It receives the current context and returns a promise that resolves to the response.
   */
  llmCaller: (context: TContext) => Promise<TResponse>;

  /**
   * Optional predicate that determines whether to stop the loop early.
   * It receives the response from the LLM and the current context.
   * If it returns true, the loop stops with `reason: 'stop_condition'`.
   *
   * If omitted, the loop never stops early: it runs until `maxLoops` is
   * reached (or the `signal` aborts). This is convenient for "run exactly N
   * turns" loops without the `() => false` boilerplate.
   */
  stopCondition?: (response: TResponse, context: TContext) => boolean | Promise<boolean>;

  /**
   * The maximum number of loops to run.
   * Defaults to 10 if not specified.
   */
  maxLoops?: number;

  /**
   * Optional cap on the total number of `llmCaller` calls in the run, counting
   * every attempt: the first call of each iteration and every `onError`
   * `'retry'`. Unlike `info.attempt`, which restarts each iteration, this
   * budget spans the whole run, so it bounds retries independently of
   * `maxLoops`.
   *
   * The budget is checked before each call is started. Once `maxModelAttempts`
   * calls have been started, the loop starts no more: it resolves with
   * `reason: 'max_model_attempts'` instead of starting the next iteration, or
   * instead of honoring an `onError` `'retry'`. Whether to retry is still up to
   * `onError`; this only enforces a hard cap. The response of the last allowed
   * call is processed normally (`stopCondition`, `onStep`, `updateContext`).
   *
   * Omit it (the default) for no limit. A value of `0` or less starts no call.
   */
  maxModelAttempts?: number;

  /**
   * Optional time budget for the run, in milliseconds, measured with
   * `Date.now()` from when the loop starts (the same clock as `durationMs`).
   *
   * The budget is checked before each `llmCaller` call is started (the first
   * call of each iteration and every `onError` `'retry'`). Once it has elapsed,
   * the loop starts no more calls and resolves with `reason: 'max_duration'`.
   *
   * This is a soft deadline: it never interrupts work that is already running.
   * An in-flight `llmCaller` call finishes, and its response is processed
   * normally (`stopCondition`, `onStep`, `updateContext`) before the loop stops.
   * To also cut off in-flight work, pass a `signal` such as
   * `AbortSignal.timeout(ms)` and forward it into `llmCaller` and your tools.
   * See `signal` for what happens when they honor or ignore it.
   *
   * Omit it (the default) for no limit. A value of `0` or less starts no call.
   */
  maxDurationMs?: number;

  /**
   * Optional callback to update the context based on the response.
   * If not provided, the context is passed as-is to the next iteration.
   * This is useful if the context is mutable or if you want to append the response to a history.
   */
  updateContext?: (response: TResponse, context: TContext) => TContext | Promise<TContext>;

  /**
   * Optional callback invoked once per iteration, after the LLM responds and
   * the stop condition is evaluated, but before `updateContext` runs.
   * Useful for logging, tracing, progress UIs, and token accounting without
   * wrapping your `llmCaller`/`updateContext` in side effects.
   * If it returns a promise, the loop awaits it before continuing.
   */
  onStep?: (step: AgentLoopStep<TResponse, TContext>) => void | Promise<void>;

  /**
   * Optional handler for errors thrown by `llmCaller`. Without it, a single
   * rejected `llmCaller` call rejects the whole loop (the default behavior).
   * With it, you decide per-error whether to `'retry'` the call, `'stop'` the
   * loop gracefully (resolving with `reason: 'error'`), or `'throw'` (re-raise).
   *
   * Only `llmCaller` failures are routed here. Errors thrown by
   * `stopCondition`, `updateContext`, or `onStep` always propagate — they are
   * programming errors, not the transient network/provider failures this hook
   * is meant to absorb. Aborts (see `signal`) also take precedence and are
   * never surfaced as errors.
   *
   * `'retry'` re-invokes `llmCaller` within the same iteration (it does not
   * consume a `maxLoops` turn). Retries are caller-bounded: use
   * `info.attempt` to stop retrying, or set `maxModelAttempts` and/or
   * `maxDurationMs` as a hard cap. Without any of these you can loop forever.
   * When a budget is exhausted, a `'retry'` is not honored and the loop
   * resolves with `'max_model_attempts'` or `'max_duration'` instead.
   * If it returns a promise, the loop awaits it before acting.
   *
   * Returning anything other than `'retry'`, `'stop'`, or `'throw'` (e.g. from
   * a JavaScript or mis-typed consumer) throws a `TypeError` with the original
   * failure attached as its `cause`, rather than silently defaulting to
   * `'throw'`.
   *
   * Note: a handler that ignores its arguments and returns a bare constant
   * action (e.g. `() => 'stop'`) needs `as const` or a return annotation
   * (`(): AgentLoopErrorAction => 'stop'`) so TypeScript infers the literal
   * rather than widening it to `string`. Handlers that inspect the error or
   * `info` (the common case) don't need this.
   */
  onError?: (
    error: unknown,
    info: AgentLoopErrorInfo<TContext>,
  ) => AgentLoopErrorAction | Promise<AgentLoopErrorAction>;

  /**
   * Optional `AbortSignal` used to cancel the loop (typed structurally as
   * {@link AgentLoopAbortSignal} so the published types stay DOM-free).
   * Once the loop observes the signal as aborted it starts no new work and
   * resolves with `reason: 'aborted'` (it does not throw). The signal is
   * checked:
   *
   * - before each iteration (and before each `onError` retry), so `llmCaller`
   *   is never called after an abort;
   * - after a response, before `updateContext` runs — so an abort that lands
   *   during `llmCaller`, `stopCondition`, `onStep`, or while a streaming
   *   consumer holds the yielded step skips `updateContext` (and any tool
   *   calls you dispatch from it), including on the last allowed iteration;
   * - before resolving `'max_loops'`.
   *
   * Precedence: a `stopCondition` that returned `true` outranks an abort
   * (the loop was already finished, so `updateContext` would not have run
   * anyway); an abort outranks `'max_loops'`. A response that arrived before
   * the abort was observed is still reported in `lastResponse` (and
   * `history`), but is not folded into `finalContext`.
   *
   * Work that is already running is not interrupted: `llmCaller`,
   * `stopCondition`, `onStep`, and `updateContext` must cooperate to cancel.
   * Forward this signal into them (e.g. to `fetch` or your tool calls) if you
   * need to abort in-flight work too.
   */
  signal?: AgentLoopAbortSignal;

  /**
   * When `true`, the result includes a `history` array holding every response
   * in order (including the final response that stopped the loop). Off by
   * default to avoid retaining every response for long-running loops; opt in
   * when you need the full transcript for debugging or replay.
   */
  collectHistory?: boolean;

  /**
   * Optional callback invoked exactly once when the run settles with a result,
   * just before `agentLoop` resolves or `agentLoopStream` returns. It receives
   * that same {@link AgentLoopResult} object, so an ordinary `for await`
   * consumer of `agentLoopStream` (which discards the generator's return value)
   * can still observe how the run ended.
   *
   * It fires for every outcome that produces a result, including runs that end
   * before any step is yielded (for example an already-aborted signal,
   * `maxLoops: 0`, or an `onError` that returns `'stop'` on the first call).
   * For a streaming consumer it runs during the final `next()` call, after the
   * last step was yielded, so it completes before a `for await` loop exits.
   *
   * It is not called when the run doesn't settle with a result:
   *
   * - the run rejects (for example `llmCaller` throws without an `onError`, or
   *   another callback throws): the error propagates to the caller instead;
   * - a streaming consumer stops iterating before the run settles (`break`,
   *   `return` or `throw` out of a `for await`, or calling `return()` on the
   *   iterator). This includes breaking out on the step whose `willStop` is
   *   `true`: the run only settles on the following `next()` call.
   *
   * If it returns a promise, the loop awaits it before resolving. An error
   * thrown by `onSettled` propagates: `agentLoop` rejects, and so does the
   * stream's final `next()`.
   */
  onSettled?: (
    result: AgentLoopResult<TResponse, TContext, AgentLoopReason>,
  ) => void | Promise<void>;

  /**
   * Initial context to start the loop with.
   */
  initialContext: TContext;
}

/**
 * The reason the loop stopped.
 * - `'stop_condition'`: the stop condition returned `true`. Outranks an abort
 *   observed in the same iteration.
 * - `'max_loops'`: the maximum number of iterations was reached.
 * - `'aborted'`: the provided `AbortSignal` was aborted. Only possible when a
 *   `signal` is passed. Outranks `'max_loops'`.
 * - `'error'`: `llmCaller` threw and `onError` returned `'stop'`. Only possible
 *   when an `onError` handler is passed.
 * - `'max_model_attempts'`: `maxModelAttempts` calls were already started, so
 *   the next iteration or `onError` retry was not started. Only possible when
 *   `maxModelAttempts` is passed.
 * - `'max_duration'`: `maxDurationMs` had elapsed, so the next iteration or
 *   `onError` retry was not started. Only possible when `maxDurationMs` is
 *   passed.
 *
 * Before each `llmCaller` call the loop checks, in order: abort, then
 * `maxDurationMs`, then `maxModelAttempts`. `'max_loops'` is reported when the
 * last allowed iteration finishes, before any budget is checked again.
 */
export type AgentLoopReason =
  'stop_condition' | 'max_loops' | 'aborted' | 'error' | 'max_model_attempts' | 'max_duration';

/**
 * Result of the agent loop.
 *
 * `TReason` narrows the possible `reason` values. Calls without a `signal`,
 * `onError`, `maxModelAttempts` or `maxDurationMs` resolve with
 * `'stop_condition' | 'max_loops'`; calls with a `signal` may also resolve with
 * `'aborted'`, calls with an `onError` may also resolve with `'error'`, and calls
 * with a budget may also resolve with `'max_model_attempts'` or
 * `'max_duration'`. See the `agentLoop` overloads.
 */
export interface AgentLoopResult<
  TResponse,
  TContext,
  TReason extends AgentLoopReason = 'stop_condition' | 'max_loops',
> {
  /**
   * The final context after the loop finished.
   *
   * Note: when the loop stops because `stopCondition` returned `true`,
   * `updateContext` is NOT called for that final iteration. This means the
   * response that triggered the stop is not folded into `finalContext` — use
   * `lastResponse` to access it. If you rely on `finalContext` as the complete
   * transcript, remember to append `lastResponse` yourself.
   */
  finalContext: TContext;

  /**
   * The last response received from the LLM.
   * undefined if the loop didn't run (e.g. maxLoops=0).
   *
   * When `reason` is `'stop_condition'`, this holds the response that triggered
   * the stop, which is intentionally not reflected in `finalContext`.
   */
  lastResponse: TResponse | undefined;

  /**
   * The reason why the loop stopped.
   */
  reason: TReason;

  /**
   * The number of iterations performed.
   */
  iterations: number;

  /**
   * Total wall-clock time the loop ran, in milliseconds (measured with
   * `Date.now()` from just before the first iteration to when the loop
   * settled).
   */
  durationMs: number;

  /**
   * Every response in order, including the final response that stopped the
   * loop. Present only when `collectHistory: true` was passed; the property is
   * omitted otherwise (so `result.history` is `undefined` and
   * `'history' in result` is `false`).
   *
   * Unlike `finalContext`, `history` always includes the terminal response —
   * so for a `'stop_condition'` stop it is the complete transcript of responses
   * without the manual `lastResponse` append `finalContext` requires.
   */
  history?: TResponse[];
}

/**
 * Whether an error is an abort-related rejection (e.g. from an aborted `fetch`).
 * Standard `AbortSignal`-aware APIs reject with a `DOMException` whose `name` is
 * `'AbortError'`. Timeout/custom-reason aborts are matched separately via
 * `error === signal.reason`, so `'TimeoutError'` is intentionally not treated as
 * an abort here — an unrelated provider `TimeoutError` must still propagate.
 */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Runs an agent loop.
 *
 * @param options Configuration options for the loop.
 * @returns A promise that resolves to the result of the loop.
 */
// When none of `signal`, `onError`, `maxModelAttempts` or `maxDurationMs` is
// present in an inline options literal (so all are inferred as `undefined`), the
// first overload applies and `reason` stays the narrow
// `'stop_condition' | 'max_loops'` union, keeping existing exhaustive handling
// compiling. Passing a `signal` and/or an `onError` without a budget matches the
// second overload, whose `reason` also includes `'aborted'` and `'error'` (the
// union these calls had before the budgets existed). Passing a budget — or
// options pre-typed as `AgentLoopOptions` (whose fields are optional) — matches
// the third overload, whose `reason` is the full `AgentLoopReason` union.
//
// Each wider union is a safe superset: `'aborted'` only actually occurs with a
// `signal`, `'error'` only with an `onError`, `'max_model_attempts'` and
// `'max_duration'` only with their budgets, and omitting `stopCondition` rules
// out `'stop_condition'`. Narrowing precisely would require multiplying
// overloads across each present/absent axis for little gain.
export function agentLoop<TResponse, TContext>(
  options: AgentLoopOptions<TResponse, TContext> & {
    signal?: undefined;
    onError?: undefined;
    maxModelAttempts?: undefined;
    maxDurationMs?: undefined;
  },
): Promise<AgentLoopResult<TResponse, TContext, 'stop_condition' | 'max_loops'>>;
export function agentLoop<TResponse, TContext>(
  options: AgentLoopOptions<TResponse, TContext> & {
    maxModelAttempts?: undefined;
    maxDurationMs?: undefined;
  },
): Promise<
  AgentLoopResult<TResponse, TContext, 'stop_condition' | 'max_loops' | 'aborted' | 'error'>
>;
export function agentLoop<TResponse, TContext>(
  options: AgentLoopOptions<TResponse, TContext>,
): Promise<AgentLoopResult<TResponse, TContext, AgentLoopReason>>;
export async function agentLoop<TResponse, TContext>(
  options: AgentLoopOptions<TResponse, TContext>,
): Promise<AgentLoopResult<TResponse, TContext, AgentLoopReason>> {
  // Drive the streaming implementation to completion, discarding the per-step
  // yields and returning the generator's final value. Keeping a single core
  // (`agentLoopStream`) means the callback and streaming entry points can never
  // drift in their loop/abort/error semantics.
  const iterator = agentLoopStream(options);
  let next = await iterator.next();
  while (!next.done) {
    next = await iterator.next();
  }
  return next.value;
}

/**
 * Runs an agent loop as an async iterator, yielding each {@link AgentLoopStep}
 * as it happens and returning the final {@link AgentLoopResult}.
 *
 * This is the streaming counterpart to {@link agentLoop} (which is implemented
 * by draining this generator), useful for rendering progress as each iteration
 * completes:
 *
 * ```ts
 * for await (const step of agentLoopStream(options)) {
 *   render(step); // { iteration, response, context, willStop }
 * }
 * ```
 *
 * `for await` consumes the yielded steps but discards the generator's return
 * value. To observe the outcome from a plain `for await`, pass `onSettled`
 * (called once with the final result before the loop exits). To get the
 * final result as a value instead, iterate manually:
 *
 * ```ts
 * const stream = agentLoopStream(options);
 * let next = await stream.next();
 * while (!next.done) {
 *   render(next.value); // a step
 *   next = await stream.next();
 * }
 * const result = next.value; // AgentLoopResult
 * ```
 *
 * A step is yielded once per iteration that produces a response (after
 * `onStep`, before `updateContext`). For a `'stop_condition'` stop — or a
 * `'max_loops'` stop that ran at least one iteration — the terminal step is
 * yielded before the result is returned. If the signal aborts after a response
 * (including while you hold a yielded step), the next `next()` call returns
 * `'aborted'` without running `updateContext`. Other outcomes may return
 * **without** yielding a step for the terminating iteration: an already-aborted
 * signal (or an abort between iterations) yields nothing, an `onError` that
 * returns `'stop'` produced no response that iteration, and `maxLoops <= 0` returns
 * `'max_loops'` without running at all — so don't rely on a final yielded step
 * in those cases. A `'max_model_attempts'` or `'max_duration'` stop also yields
 * no step for the call it did not start. `reason` includes `'aborted'`/`'error'`
 * when a `signal`/`onError` is used, and the budget reasons when a budget is
 * set; unlike {@link agentLoop} there is no narrowing overload, so consumers
 * switch on the full union.
 *
 * @param options Configuration options for the loop (identical to `agentLoop`).
 */
export async function* agentLoopStream<TResponse, TContext>(
  options: AgentLoopOptions<TResponse, TContext>,
): AsyncGenerator<
  AgentLoopStep<TResponse, TContext>,
  AgentLoopResult<TResponse, TContext, AgentLoopReason>,
  void
> {
  const {
    llmCaller,
    stopCondition,
    maxLoops = 10,
    // `Infinity` means "no limit": the `>=` budget checks below never pass.
    maxModelAttempts = Infinity,
    maxDurationMs = Infinity,
    updateContext,
    onStep,
    onError,
    signal,
    collectHistory,
    onSettled,
    initialContext,
  } = options;

  const startTime = Date.now();
  let currentContext = initialContext;
  let lastResponse: TResponse | undefined;
  let iterations = 0;
  // Total `llmCaller` calls started in this run, across iterations and retries.
  let modelAttempts = 0;
  // Only allocate the transcript when opted in, so long loops don't retain
  // every response by default.
  const history: TResponse[] | undefined = collectHistory ? [] : undefined;

  // Single exit point for every result, so `durationMs`, `history` and
  // `onSettled` are applied consistently at every return site. Only reached
  // when the run settles: a rejection or an early `return()` on the iterator
  // never gets here, so `onSettled` can't report an outcome that didn't happen.
  const settle = async (
    reason: AgentLoopReason,
  ): Promise<AgentLoopResult<TResponse, TContext, AgentLoopReason>> => {
    const result: AgentLoopResult<TResponse, TContext, AgentLoopReason> = {
      finalContext: currentContext,
      lastResponse,
      reason,
      iterations,
      durationMs: Date.now() - startTime,
      // Omit `history` entirely when not collecting, so `'history' in result`
      // reflects whether collection was enabled (an empty array still means
      // "collected, zero responses").
      ...(history !== undefined ? { history } : {}),
    };
    if (onSettled) {
      await onSettled(result);
    }
    return result;
  };

  const abortedResult = (): Promise<AgentLoopResult<TResponse, TContext, AgentLoopReason>> =>
    settle('aborted');

  // Checked before every `llmCaller` call is started — the first call of an
  // iteration and every `onError` retry — so neither an abort nor an exhausted
  // budget can be followed by another model call. Abort comes first: an
  // explicit cancellation outranks a budget that ran out at the same time.
  const reasonNotToCall = (): AgentLoopReason | undefined => {
    if (signal?.aborted) {
      return 'aborted';
    }
    if (Date.now() - startTime >= maxDurationMs) {
      return 'max_duration';
    }
    if (modelAttempts >= maxModelAttempts) {
      return 'max_model_attempts';
    }
    return undefined;
  };

  while (iterations < maxLoops) {
    // Don't start an iteration (and so never call llmCaller) once the signal
    // is aborted or a budget is exhausted. This also covers an already-aborted
    // signal (or an empty budget) before the first iteration, which then
    // reports `iterations: 0`.
    const stopBeforeIteration = reasonNotToCall();
    if (stopBeforeIteration) {
      return settle(stopBeforeIteration);
    }

    iterations++;

    let response: TResponse;
    // Attempt loop: `onError` may request a retry, re-calling `llmCaller`
    // without consuming another `maxLoops` turn. `attempt` starts at 1 and
    // increments per retry so callers can bound retries via `info.attempt`.
    let attempt = 0;
    for (;;) {
      attempt++;
      modelAttempts++;
      try {
        response = await llmCaller(currentContext);
        break;
      } catch (error) {
        // If the caller forwarded this signal into llmCaller/fetch, aborting an
        // in-flight request rejects with the signal's `reason` (an AbortError by
        // default, a TimeoutError for AbortSignal.timeout(), or a custom reason).
        // Normalize only that cancellation path into a clean 'aborted' result.
        // An abort is a cancellation, not a failure, so it takes precedence over
        // `onError` and is never handed to it. The `reason !== undefined` guard
        // avoids masking an error that rejects with `undefined` when a custom
        // signal is aborted without a reason.
        const matchesReason = signal?.reason !== undefined && error === signal.reason;
        if (signal?.aborted && (matchesReason || isAbortError(error))) {
          return abortedResult();
        }

        // No handler: preserve the default of rejecting the whole loop.
        if (!onError) {
          throw error;
        }

        // Remember whether the signal was already aborted so we can tell a
        // *transition* (the caller cancels while onError runs) from a genuine
        // error that merely raced with a prior abort.
        const abortedBeforeHandler = Boolean(signal?.aborted);
        let action: AgentLoopErrorAction;
        try {
          action = await onError(error, {
            context: currentContext,
            iteration: iterations,
            attempt,
          });
        } catch (handlerError) {
          // If the caller cancelled while onError was running, honor the abort
          // over the handler's own rejection — the same precedence applied to a
          // handler that aborts and then returns an action. Otherwise the
          // handler error, like any programming error, propagates.
          if (!abortedBeforeHandler && signal?.aborted) {
            return abortedResult();
          }
          throw handlerError;
        }

        // An abort that lands *during* the handler outranks the returned
        // action: the caller cancelled mid-decision, so resolve 'aborted'
        // whatever it says. A genuine error that only raced with an earlier
        // abort is still handled below (a 'retry' can't spin — see the
        // top-of-loop guard).
        if (!abortedBeforeHandler && signal?.aborted) {
          return abortedResult();
        }

        if (action === 'retry') {
          // Never re-call llmCaller once the signal is aborted (this stops a
          // retry from spinning after an abort that raced with a genuine
          // error) or a budget is exhausted. `onError` decides whether to
          // retry; the budgets only cap how many calls and how long.
          const stopBeforeRetry = reasonNotToCall();
          if (stopBeforeRetry) {
            return settle(stopBeforeRetry);
          }
          continue;
        }
        if (action === 'stop') {
          return settle('error');
        }
        if (action === 'throw') {
          // The default action: re-raise the original error unchanged.
          throw error;
        }

        // Any other value means a misconfigured handler (e.g. a typo'd action
        // from a JavaScript or mis-typed consumer). Surface it loudly rather
        // than silently behaving like 'throw', and keep the original failure
        // reachable as the TypeError's `cause`.
        const invalidActionError = new TypeError(
          `onError must return 'retry', 'stop', or 'throw'; received ${String(action)}`,
        );
        (invalidActionError as Error & { cause?: unknown }).cause = error;
        throw invalidActionError;
      }
    }
    lastResponse = response;
    history?.push(response);

    const shouldStop = stopCondition ? await stopCondition(response, currentContext) : false;

    const step: AgentLoopStep<TResponse, TContext> = {
      iteration: iterations,
      response,
      context: currentContext,
      willStop: shouldStop || iterations >= maxLoops || Boolean(signal?.aborted),
    };

    if (onStep) {
      await onStep(step);
    }

    // `onStep` (or an external task) may abort the signal after `willStop` was
    // first computed. The step is streamed after `onStep`, so reflect a late
    // abort before yielding; `willStop` only ever flips false -> true here.
    if (!step.willStop && signal?.aborted) {
      step.willStop = true;
    }

    // Surface the step to streaming consumers. `agentLoop` drives this to
    // completion and ignores the yielded value.
    yield step;

    // A satisfied stop condition outranks an abort: the loop is finished and
    // there is no further work for the abort to prevent.
    if (shouldStop) {
      return settle('stop_condition');
    }

    // Cancellation boundary between the model response and `updateContext`,
    // which is where callers typically dispatch tool calls. An abort observed
    // here (during `llmCaller`, `stopCondition`, `onStep`, or while a streaming
    // consumer held the yielded step) must not start that new work. This holds
    // on the last allowed iteration too, so the abort outranks `'max_loops'`.
    if (signal?.aborted) {
      return abortedResult();
    }

    if (updateContext) {
      currentContext = await updateContext(response, currentContext);
    }
  }

  // An abort that lands while the final iteration's `updateContext` is running
  // can't stop that call (it must cooperate with the signal itself), but it
  // still outranks `'max_loops'` so cancellation is reported consistently
  // whichever iteration it lands in. This check also reports an already-aborted
  // signal when the loop body never runs (`maxLoops <= 0`).
  if (signal?.aborted) {
    return abortedResult();
  }

  return settle('max_loops');
}
