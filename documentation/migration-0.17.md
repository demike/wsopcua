# Migrating to 0.17

0.17 makes the client's lifecycle explicit, restores sessions after a server restart, writes NodeId strings as the OPC UA specification defines them, and stops exposing user credentials. Six changes can break existing code. They are listed first, each with what to change. After them come the fixes and additions that need no change but alter behaviour you may notice.

The lifecycle terms used below (connection loss, giving up, restored and closed sessions) are defined in the [glossary](../GLOSSARY.md).

## Breaking changes

### 1. `ClientSubscription.subscriptionId` no longer holds the subscription's state

`subscriptionId` used to be `'pending'` before the server answered and was overwritten with `'terminated'` on `terminate()`. It is now the server's id, `number | undefined`, and it does not change when the subscription is terminated. The state has its own property. (#87)

```ts
// before
if (subscription.subscriptionId === 'terminated') { … }
if (typeof subscription.subscriptionId === 'number') { … }

// now
subscription.state; // 'pending' | 'active' | 'failed' | 'terminated'
if (subscription.state === 'terminated') { … }
if (subscription.isActive()) { … } // state === 'active'
```

A subscription the server cannot create goes to `'failed'` and emits `create_failed`; see [Subscriptions](#subscriptions).

### 2. A client that gives up reconnecting disconnects, and closes its sessions

When the reconnection ran out of attempts, the client used to emit only `after_reconnection(err)`. Its sessions stayed in place with `closed === false`, and every request failed with "Invalid Channel". Now giving up is a disconnect (#91):

- every session emits `session_closed` with `BadConnectionClosed`, and `session.closed` becomes `true`;
- their subscriptions become `'terminated'` and emit `terminated`;
- the client goes to `state === 'disconnected'` and emits `close` **with the reason**.

The same happens when the connection is lost and no reconnection is configured (`connectionStrategy.maxRetry: 0`), or when the server closes the connection.

```ts
client.on('close', (err) => {
  if (err) {
    // the client disconnected on its own: it gave up reconnecting, or the connection was lost
  } else {
    // disconnect() was called
  }
});

client.state; // 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
client.connected; // state === 'connected'
```

To keep the sessions and re-attach them yourself after a new `connect()` (`await client.reactivateSessionP(session, {})`, which replays the identity they were activated with), set `keepPendingSessionsOnDisconnect: true`. They are then only detached from the client (`session.client === null`), not closed, and their subscriptions stay as they are.

Related changes to `ClientSession`:

- `session.closed` is `true` exactly when `session_closed` has been emitted.
- `session.hasBeenClosed()` is the same as `session.closed`. It used to also be `true` for a session that was only detached from its client.
- A session's subscriptions are terminated when the session is closed, also by `session.close()`.

### 3. A session the server ended is restored, not closed

After a server restart, the client used to receive `session_closed(BadSessionClosed)`, failed to re-activate the session, and then disconnected itself without saying why. Following OPC UA Part 4 §6.7, it now restores the session: it re-activates it, or creates a new session on the server and carries the subscriptions over. The application keeps the same `ClientSession` object; its `sessionId` changes. (#92, [ADR 0002](./adr/0002-server-ended-sessions-are-restored.md))

- `session_closed` is no longer emitted for `BadSessionClosed` or `BadSessionIdInvalid`. The session emits `session_restored` once it is usable again.
- `session_closed` is emitted only when the session cannot be restored, with the status the server answered (otherwise `BadSessionIdInvalid`). Only that session is closed; the client stays connected, and you can create a new session.
- This also applies when the server ends a session while the connection is up, e.g. after a session timeout on the server.
- After a connection loss, the client stays `'reconnecting'` until its sessions have been restored. `connection_reestablished` is emitted after that, no longer before, so sessions are usable when it arrives.

```ts
// before: treat a server-side session end as "create a new session"
session.on('session_closed', () => recreateSessionAndSubscriptions());

// now: the session comes back by itself
session.on('session_restored', () => refreshUi());
session.on('session_closed', (status) => {
  // the session could not be restored (or the client gave up): create a new one if needed
});
```

### 4. `makeExpandedNodeId` creates ids from strings like `makeNodeId`

`makeExpandedNodeId` used to accept only numbers, and turned a string like `'12abc'` into the numeric id `12`. It now handles values exactly like `makeNodeId`: a number gives a numeric id, a GUID string a Guid id, any other string a String id, and a `Uint8Array` an opaque id. (#93)

```ts
makeExpandedNodeId('myStringID', undefined, 'urn:engel:robot'); // String id with a namespace uri
makeExpandedNodeId(1000, 2); // numeric id, as before

// changed: a numeric string is a String id now, as with makeNodeId
makeExpandedNodeId('123'); // String id "123" – pass 123 for a numeric id
```

Strings in NodeId syntax (`'ns=2;i=5'`, `'nsu=urn:x;s=a'`, …) are rejected; parse them with `coerceExpandedNodeId`, which is now exported from the package root.

### 5. NodeId strings follow OPC UA Part 6 §5.1.12

`NodeId.toString()`, `ExpandedNodeId.toString()` and their `toJSON()` (and so `JSON.stringify` of results containing NodeIds) now produce the format of [OPC UA Part 6 §5.1.12](https://reference.opcfoundation.org/Core/Part6/v105/docs/5.1.12). (#94)

| NodeId                       | before                 | now                       |
| ---------------------------- | ---------------------- | ------------------------- |
| numeric, namespace 0         | `ns=0;i=85`            | `i=85`                    |
| string, namespace 2          | `ns=2;s=Demo`          | `ns=2;s=Demo` (unchanged) |
| opaque                       | `ns=2;b=0141ff` (hex)  | `ns=2;b=AUH/` (base64)    |
| expanded, with namespace uri | `nsu=urn:x;ns=3;i=7`   | `nsu=urn:x;i=7`           |
| expanded, `;` in the uri     | `nsu=urn:a;b;ns=0;i=5` | `nsu=urn:a%3Bb;i=5`       |

GUIDs keep their upper case, and a null opaque id is still written as `b=<null>`.

What to change:

- **String comparisons.** Compare ids instead of their text: `NodeId.sameNodeId(a, b)`. Where literals are needed, drop `ns=0;` (`'ns=0;i=85'` → `'i=85'`).
- **Stored opaque NodeId strings.** `b=` is read as base64 now; a value that is not base64 is rejected. Opaque NodeId strings stored by earlier versions in hex must be re-created from their NodeId. Converting the hex text is only safe if every byte was `0x10` or higher: before 0.17, `toString()` dropped the leading zero of smaller bytes, so those strings do not identify their bytes.
- **Namespace index next to a uri.** An `ExpandedNodeId` with a namespace uri is written with the uri only, so reading the string back gives namespace index 0 and the uri. Map it to the index with `resolveExpandedNodeId` (now exported from the package root).

Reading stays tolerant: an explicit `ns=0;` and a namespace index next to `nsu=` are still accepted.

The binary and JSON wire encodings do not use the string form and are unchanged.

### 6. `session.userIdentityInfo` has been removed

`session.userIdentityInfo` was a public, writable field holding the full credentials, including the password. The credentials are now kept internally, outside the session object, and only used to re-activate the session after a connection loss. (#95)

```ts
// before
const user = session.userIdentityInfo?.userName;
client.changeSessionIdentityP(session, { userIdentityInfo: { userName: 'jane', password: '…' } });

// now
session.userIdentity;
// { type: 'anonymous' } | { type: 'userName', userName: 'jane' } | { type: 'issued' }
// undefined until the first activation; still readable after the session is closed

await session.changeIdentityP({ userName: 'jane', password: '…' }); // or null for anonymous
```

If `changeIdentityP` fails, it rejects with the server status, and the session keeps its previous identity. `client.changeSessionIdentity(P)` still exists.

The types `UserIdentityInfo`, `UserIdentity` and the guards `isAnonymous`, `isUserNamePassword`, `isIssued` and `isX509` are exported from the package root.

An X509 identity (`{ certificateData }`) is now rejected with "X509 user identities are not supported". It used to be activated as anonymous.

## Behaviour changes that need no code change

### Event listeners

An exception thrown by an event listener of the client, a session, a subscription, a monitored item or an alarm no longer breaks the library code that emitted the event, and the remaining listeners are still called. The exception is re-thrown asynchronously, so it still appears as an uncaught error in the console, in `window.onerror` and in error monitoring. Do not rely on a throwing listener to abort what the client is doing. (#88, [ADR 0001](./adr/0001-safe-listeners-on-public-emitters.md))

A request callback that throws is no longer called a second time with an `Internal Error`; its exception is reported the same way. (#89)

### Connecting

Opening the WebSocket is limited by the transport timeout, 10 s by default, which the HEL/ACK handshake already used. A server that does not accept the connection in time fails that attempt, and the reconnection strategy retries it. The timeout can now be set per client (#90):

```ts
new OPCUAClient({ transportTimeout: 5000 });
```

### Sessions

- An activation answered with a Good result other than plain `Good` (e.g. `GoodPasswordChangeRequired`) is a successful activation. It used to be reported as an error although the server had activated the session. (#95)
- `session.changeIdentity(P)` changes the user of a session; activating the same user again is an ordinary activation. (#95)

### Subscriptions

- A subscription the server cannot create emits `create_failed` and goes to the `'failed'` state. `monitor()` calls waiting for it fail instead of waiting forever. (#84)
- `ClientSubscription.create(session, options, cb)` and `ClientSubscription.createP(session, options)` hand back the subscription once it has been created, or the creation error. (#84)

### Other fixes

- `findServersOnNetwork` answers when the server sends an unexpected response, and passes the response's `lastCounterResetTime` to the callback as a third argument. (#85)
- Opaque NodeIds whose bytes are below `0x10` round-trip through their string again. (#86)
