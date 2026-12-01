# Listener errors are contained only on public emitters and re-thrown in a microtask

A listener that throws used to unwind into the library code that called `emit()`. In the keep-alive path this made the secure channel call a request callback a second time, and keep-alive stopped for good. The emitters application code subscribes to now call their listeners through `SafeEventEmitter`: `OPCUAClientBase`, `ClientSession`, `ClientSubscription`, `MonitoredItemBase`, `MonitoredItemGroup` and `ClientAlarm`. It catches a listener's exception, keeps calling the remaining listeners, and re-throws the error with `queueMicrotask(() => { throw err })`. Internal emitters (transport, message builders, secure channel, chunk managers, keep-alive manager, backoff, watchdog) keep the plain `EventEmitter`, because their own try/catch around `emit('message')` and their deliberate throws are part of how they handle errors.

## Considered Options

- **Containing errors in every emitter**: rejected. It would silently disable the message builders' error handling around `emit('message')`, and it would turn throwing listeners used as test assertions into silent passes.
- **Logging only (`console.error`)**: rejected. Error monitoring (`window.onerror`, Sentry) and test runners would not see the error, so broken application code would go unnoticed.
- **A dedicated `listener_error` event**: rejected. It adds an event to every emitter, needs its own listener, and loops if that listener throws.
- **`reportError()`**: rejected. It is not available in Node or happy-dom, so a fallback path would be needed anyway. In a browser, a microtask re-throw reaches the same places.
- **`setTimeout` re-throw**: rejected. It is held back while fake timers are installed, so the error can be lost or show up in a different test.
- **A switch to restore synchronous propagation**: rejected. The microtask re-throw keeps the original stack, and a switch would add a second behaviour to maintain.
