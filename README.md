# llm-agent-loop

[![npm version](https://img.shields.io/npm/v/llm-agent-loop.svg)](https://www.npmjs.com/package/llm-agent-loop)
[![CI](https://github.com/rjolaverria/llm-agent-loop/actions/workflows/test.yml/badge.svg)](https://github.com/rjolaverria/llm-agent-loop/actions/workflows/test.yml)
[![license](https://img.shields.io/npm/l/llm-agent-loop.svg)](https://github.com/rjolaverria/llm-agent-loop/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/llm-agent-loop.svg)](https://nodejs.org)

A lightweight, provider-agnostic agent loop for building LLM agents in TypeScript.

## Features

- **Generic**: Works with any LLM provider (OpenAI, Anthropic, Gemini, etc.).
- **Flexible**: Custom stop conditions, context updates, and max loop limits.
- **Bounded**: Optional caps on total model calls and run time, so retries can't run away.
- **Observable**: Per-step `onStep` callback or a streaming `agentLoopStream` async iterator.
- **Type-Safe**: Written in TypeScript with generic types for response and context.
- **Zero Dependencies**: Pure logic, no bloat.

## Installation

```bash
npm install llm-agent-loop
```

## Usage

```typescript
import { agentLoop } from 'llm-agent-loop';

// Define your context type
interface MyContext {
  messages: { role: string; content: string }[];
}

// Run the loop
const result = await agentLoop<string, MyContext>({
  initialContext: { messages: [] },

  // Function to call your LLM
  llmCaller: async (ctx) => {
    // Call OpenAI, Anthropic, etc.
    return 'Response from LLM';
  },

  // Condition to stop the loop
  stopCondition: (response, context) => {
    return response.includes('DONE');
  },

  // Optional: Update context based on response
  updateContext: (response, ctx) => {
    return {
      messages: [...ctx.messages, { role: 'assistant', content: response }],
    };
  },

  maxLoops: 5,
});

console.log(result.reason); // 'stop_condition' or 'max_loops'
console.log(result.lastResponse);
```

### Real-provider example

The snippet above uses a stubbed `llmCaller`. For an end-to-end example against a
real provider — a Claude tool-calling loop that executes tools and feeds the
results back — see [`examples/anthropic-tool-call.ts`](https://github.com/rjolaverria/llm-agent-loop/blob/main/examples/anthropic-tool-call.ts)
and the [examples README](https://github.com/rjolaverria/llm-agent-loop/tree/main/examples).

## API

### `agentLoop(options)`

Runs the agent loop.

#### Options

- `llmCaller`: `(context: TContext) => Promise<TResponse>` - Function to call the LLM.
- `stopCondition?`: `(response: TResponse, context: TContext) => boolean | Promise<boolean>` - Optional predicate to stop the loop early. If omitted, the loop never stops early and runs until `maxLoops` (or the `signal` aborts).
- `maxLoops?`: `number` (default: 10) - Maximum number of iterations.
- `maxModelAttempts?`: `number` (default: no limit) - Maximum total `llmCaller` calls in the run, counting `onError` retries. Once spent, the loop starts no more calls and resolves with `reason: 'max_model_attempts'`. See [Budgets](#budgets-maxmodelattempts-and-maxdurationms).
- `maxDurationMs?`: `number` (default: no limit) - Time budget for the run, in milliseconds. Once elapsed, the loop starts no more calls and resolves with `reason: 'max_duration'`. It never interrupts a call that is already running. See [Budgets](#budgets-maxmodelattempts-and-maxdurationms).
- `updateContext?`: `(response: TResponse, context: TContext) => TContext | Promise<TContext>` - Optional function to update context.
- `onStep?`: `(step: AgentLoopStep<TResponse, TContext>) => void | Promise<void>` - Optional per-iteration callback for observability (logging, tracing, progress, token accounting). Called after each LLM response and stop-condition check, before `updateContext` runs. If it returns a promise, the loop awaits it.
- `onError?`: `(error: unknown, info: AgentLoopErrorInfo<TContext>) => 'retry' | 'stop' | 'throw' | Promise<...>` - Optional handler for errors thrown by `llmCaller`. Decide per-error whether to `'retry'` the call, `'stop'` the loop (resolving with `reason: 'error'`), or `'throw'` (re-raise). Only `llmCaller` failures are routed here; errors from `stopCondition`/`updateContext`/`onStep` and aborts always take precedence. See [Error handling](#error-handling-with-onerror).
- `signal?`: `AbortSignal` - Optional signal to cancel the loop. Once the loop sees the abort it starts no new work — no further `llmCaller` calls and no `updateContext` for a response that arrived after the abort — and resolves with `reason: 'aborted'` (it does not throw). Work that is already running is not interrupted — forward the signal into your `llmCaller` (e.g. to `fetch`) and your tool calls to abort them too. See [Cancellation](#cancellation-with-abortsignal).
- `collectHistory?`: `boolean` (default: false) - When true, the result includes a `history` array of every response in order. Opt-in to avoid retaining every response for long-running loops.
- `onSettled?`: `(result: AgentLoopResult<TResponse, TContext, AgentLoopReason>) => void | Promise<void>` - Optional callback invoked exactly once when the run settles with a result, just before `agentLoop` resolves or `agentLoopStream` returns. Lets a plain `for await` consumer observe how the run ended. Not called if the run rejects or a stream consumer stops iterating early. See [Observing the outcome](#observing-the-outcome-with-onsettled).
- `initialContext`: `TContext` - Initial state.

Each `onStep` receives an `AgentLoopStep`:

- `iteration`: `number` - 1-based index of the current iteration.
- `response`: `TResponse` - The response from `llmCaller` this iteration.
- `context`: `TContext` - The context that produced this response (before `updateContext` runs). This is the live reference, not a snapshot — if your `updateContext` mutates in place, copy it inside `onStep` for a stable snapshot.
- `willStop`: `boolean` - Whether the loop will stop after this iteration (stop condition met, `maxLoops` reached, or the `signal` was aborted). An abort during `onStep` is reflected before the step is yielded; an abort after the step is yielded can't change it, but the loop still stops before `updateContext`.

```typescript
const result = await agentLoop<string, MyContext>({
  // ...
  onStep: ({ iteration, response, willStop }) => {
    console.log(`[step ${iteration}] ${response}${willStop ? ' (last)' : ''}`);
  },
});
```

#### Returns

- `finalContext`: `TContext` - The context after the loop finishes. See the note below about the final response.
- `lastResponse`: `TResponse | undefined` - The last response from the LLM.
- `reason`: `'stop_condition' | 'max_loops' | 'aborted' | 'error' | 'max_model_attempts' | 'max_duration'` - Why the loop stopped (`'aborted'` only with a `signal`; `'error'` only with an `onError` that returned `'stop'`; `'max_model_attempts'` and `'max_duration'` only with those budgets). If a stop condition and an abort land in the same iteration, `'stop_condition'` wins; `'aborted'` wins over `'max_loops'` and over the budgets. Calls that pass none of `signal`, `onError` or a budget are typed with just `'stop_condition' | 'max_loops'`.
- `iterations`: `number` - Number of iterations performed.
- `durationMs`: `number` - Total wall-clock time of the loop, in milliseconds.
- `history?`: `TResponse[]` - Every response in order, including the one that stopped the loop. Present only when `collectHistory: true`; the property is omitted otherwise (so `result.history` is `undefined`). Unlike `finalContext`, `history` always includes the terminal response, so it's the complete transcript for a `'stop_condition'` stop without the manual append `finalContext` needs.

#### Error handling with `onError`

By default, a single rejected `llmCaller` call rejects the whole loop and discards accumulated context. Since agent loops are long-lived and expect transient failures (rate limits, network blips), pass an `onError` handler to decide what to do per-error:

```typescript
const result = await agentLoop<string, MyContext>({
  // ...
  onError: (error, { attempt }) => {
    if (attempt < 3) return 'retry'; // re-call llmCaller (same iteration)
    return 'throw'; // give up after 3 attempts
  },
});
```

The handler returns one of:

- `'retry'` — call `llmCaller` again with the same context. Retries stay within the same iteration (they don't consume a `maxLoops` turn) and are **caller-bounded**: use `attempt` from the handler's second argument (`info`, destructured as `{ attempt }` above; 1-based, increments per retry) to stop, or set a [budget](#budgets-maxmodelattempts-and-maxdurationms) as a hard cap. Without either, the loop retries forever.
- `'stop'` — stop the loop gracefully; the result's `reason` is `'error'`.
- `'throw'` — re-throw the original error (the default when no `onError` is given).

`info` is `{ context, iteration, attempt }`. Only `llmCaller` failures are routed to `onError` — errors thrown by `stopCondition`, `updateContext`, or `onStep` are treated as programming errors and always propagate. An aborted `signal` takes precedence: an abort-caused rejection resolves `'aborted'` without calling `onError`, and if the signal aborts _while_ `onError` is running the loop resolves `'aborted'` regardless of the returned action.

> A handler that ignores its arguments and returns a bare constant (e.g. `() => 'stop'`) needs `as const` or a return annotation (`(): AgentLoopErrorAction => 'stop'`) so TypeScript infers the literal. Handlers that inspect `error`/`info` don't need this.

#### Fixed-iteration loops (no `stopCondition`)

`stopCondition` is optional. Omit it to run a fixed number of turns and let `maxLoops` terminate the loop — no `() => false` boilerplate required:

```typescript
const result = await agentLoop<string, MyContext>({
  initialContext: { messages: [] },
  llmCaller: async (ctx) => 'Response from LLM',
  maxLoops: 3, // run exactly 3 iterations
});

console.log(result.reason); // 'max_loops'
```

#### Cancellation with `AbortSignal`

```typescript
const controller = new AbortController();

// Cancel from a UI "Stop" button or a timeout.
setTimeout(() => controller.abort(), 5000);

const result = await agentLoop<string, MyContext>({
  // ...
  signal: controller.signal,
});

if (result.reason === 'aborted') {
  console.log('Loop was cancelled.');
}
```

Once the loop sees the abort, it starts no new work. It checks the signal:

- **before each iteration** (and before each `onError` retry), so `llmCaller` is never called after an abort;
- **after a response, before `updateContext`**. If the abort lands during `llmCaller`, `stopCondition` or `onStep`, or while a streaming consumer holds the yielded step, `updateContext` does not run. Any tool calls you dispatch from it are skipped too. This also applies on the last allowed iteration;
- **before resolving `'max_loops'`**.

Precedence when outcomes land in the same iteration:

| Same iteration                                         | `reason`                                |
| ------------------------------------------------------ | --------------------------------------- |
| `stopCondition` returned `true` and signal aborted     | `'stop_condition'`                      |
| Last allowed iteration (`maxLoops`) and signal aborted | `'aborted'`                             |
| `llmCaller` rejected because of the abort              | `'aborted'` (never handed to `onError`) |

When the abort is observed after a response arrived, that response is still in `lastResponse` (and `history`), but it is not folded into `finalContext`, because `updateContext` never ran for it.

Work that is already running is not interrupted. `llmCaller`, `stopCondition`, `onStep` and `updateContext` must cooperate to cancel. To cancel the in-flight request too, forward `signal` into your provider call (most SDKs and `fetch` accept one) and into any tools you run from `updateContext`.

#### Budgets: `maxModelAttempts` and `maxDurationMs`

`onError` decides _whether_ to retry. The budgets put a hard cap on _how many_ model calls and _how long_, whatever `onError` returns. Both are opt-in; without them the loop behaves exactly as before.

```typescript
const result = await agentLoop<string, MyContext>({
  // ...
  maxLoops: 10,
  onError: () => 'retry' as const, // provider-specific retry policy stays with you
  maxModelAttempts: 20, // at most 20 llmCaller calls in total, retries included
  maxDurationMs: 60_000, // start no new call after 60 seconds
});

if (result.reason === 'max_model_attempts' || result.reason === 'max_duration') {
  console.log('Budget exhausted after', result.iterations, 'iterations');
}
```

- **What counts:** `maxModelAttempts` counts every `llmCaller` call in the run: the first call of each iteration and every retry. It spans iterations (unlike `info.attempt`, which restarts each iteration), so it bounds retries independently of `maxLoops`. `maxDurationMs` is measured with `Date.now()` from when the loop starts, the same clock as `durationMs`.
- **When they're checked:** before each `llmCaller` call is started. When a budget is exhausted, the loop doesn't start the next iteration, or doesn't honor an `onError` `'retry'`, and resolves with `'max_model_attempts'` or `'max_duration'`. `onError` still runs for every failure, and `'stop'` and `'throw'` behave as usual.
- **The last allowed call** is processed normally: its response goes through `stopCondition`, `onStep` and `updateContext`, so it is in `finalContext` (as with `'max_loops'`).
- **A value of `0` or less** starts no call. The loop resolves immediately with `iterations: 0`.

**Precedence** before each call: abort first, then `maxDurationMs`, then `maxModelAttempts`. `'stop_condition'` and `'max_loops'` are decided when an iteration finishes, so they win over a budget that ran out during that iteration.

**In-flight work:** `maxDurationMs` is a soft deadline. It never interrupts a call that is already running, so a slow call can finish after the budget, and its response is still processed. To cut off in-flight work as well, also pass a `signal` that fires at the deadline:

```typescript
const result = await agentLoop<string, MyContext>({
  // ...
  maxDurationMs: 60_000,
  signal: AbortSignal.timeout(60_000), // combine with your own: AbortSignal.any([...])
});
```

What happens then depends on whether your code honors the signal:

- **If `llmCaller` honors it** (you forward the signal to `fetch` or your SDK), the in-flight call rejects with the signal's reason and the loop resolves `'aborted'`, without calling `onError`. If the signal fires while `updateContext` is running, your tools stop early only if you forward the signal to them too.
- **If `llmCaller` ignores it**, the call runs to completion. Its response is still reported (`lastResponse`, `history`, `onStep`), but `updateContext` does not run for it and the loop resolves `'aborted'`. See [Cancellation](#cancellation-with-abortsignal).

### `agentLoopStream(options)`

The streaming counterpart to `agentLoop`. It takes the **same options** and is an async generator that `yield`s each [`AgentLoopStep`](#options) as it happens — ideal for rendering progress as each iteration completes. `agentLoop` is itself implemented by draining this generator, so the two share identical loop, abort, and error semantics.

```typescript
import { agentLoopStream } from 'llm-agent-loop';

for await (const step of agentLoopStream<string, MyContext>({/* ...same options... */})) {
  console.log(`[step ${step.iteration}] ${step.response}${step.willStop ? ' (last)' : ''}`);
}
```

A step is yielded once per iteration that produces a response (after `onStep`, before `updateContext`). For a `'stop_condition'` stop — or a `'max_loops'` stop that ran at least one iteration — the terminal step is yielded before the result is returned. Other outcomes may return **without** a step for the terminating iteration: an already-aborted signal yields nothing, an `onError` that returns `'stop'` produced no response that iteration, and `maxLoops <= 0` returns `'max_loops'` without running at all. If the signal aborts while you hold a yielded step, the next `next()` returns `'aborted'` without running `updateContext`. `for await` consumes the steps but discards the generator's **return value** (the `AgentLoopResult`). To observe the outcome from a plain `for await`, pass [`onSettled`](#observing-the-outcome-with-onsettled). To get the final result as a value instead, iterate manually:

```typescript
const stream = agentLoopStream<string, MyContext>({/* ... */});

let next = await stream.next();
while (!next.done) {
  render(next.value); // a step
  next = await stream.next();
}

const result = next.value; // AgentLoopResult — reason, finalContext, durationMs, ...
```

Unlike `agentLoop`, there is no reason-narrowing overload — `result.reason` is the full `AgentLoopReason` union (`'stop_condition' | 'max_loops' | 'aborted' | 'error' | 'max_model_attempts' | 'max_duration'`).

#### Observing the outcome with `onSettled`

`onSettled` is called exactly once with the final `AgentLoopResult` when the run settles. It runs during the stream's final `next()` call, after the last step is yielded, so it finishes before a `for await` loop exits:

```typescript
for await (const step of agentLoopStream<string, MyContext>({
  // ...same options...
  onSettled: (result) => {
    renderDone(result.reason, result.iterations); // e.g. 'stop_condition', 'aborted', 'max_duration'
  },
})) {
  render(step);
}
```

- **Every outcome that produces a result** triggers it: `'stop_condition'`, `'max_loops'`, `'aborted'`, `'error'`, `'max_model_attempts'` and `'max_duration'`. This includes runs that end without yielding any step, such as an already-aborted signal, `maxLoops: 0`, or an `onError` that returns `'stop'` on the first call.
- **No result, no call:**
  - **The run rejects** (for example `llmCaller` throws without an `onError`, or a callback throws). The error propagates to your `for await` or `agentLoop` call instead.
  - **You stop iterating early** (`break`, `return` or `throw` out of the `for await`, or `stream.return()`). This includes breaking out on the step whose `willStop` is `true`: the run only settles on the following `next()` call, so an early exit is never reported as a finished run.
- **Async callbacks** are awaited before the loop resolves. An error thrown by `onSettled` propagates (rejecting `agentLoop` or the stream's final `next()`).
- **Same object:** the result passed to `onSettled` is the one `agentLoop` resolves with and `agentLoopStream` returns. `agentLoop` calls it too.

#### Note: the final response is not folded into `finalContext` on stop

The loop runs in this order each iteration: call `llmCaller` → check `stopCondition` → (if not stopping) run `updateContext`. When `stopCondition` returns `true`, the loop returns **before** `updateContext` runs, so the response that triggered the stop is **not** merged into `finalContext`.

That final response is always available as `result.lastResponse`. If you use `finalContext` as your complete message history/transcript, append `lastResponse` yourself when `reason` is `'stop_condition'`:

```typescript
const result = await agentLoop<string, MyContext>({/* ... */});

// finalContext.messages does NOT include the response that stopped the loop.
const fullMessages =
  result.reason === 'stop_condition' && result.lastResponse !== undefined
    ? [...result.finalContext.messages, { role: 'assistant', content: result.lastResponse }]
    : result.finalContext.messages;
```

_This project was created with [Google Antigravity](https://antigravity.google/)._
