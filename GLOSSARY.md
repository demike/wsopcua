# wsopcua client

A browser OPC UA client: it connects to an OPC UA server over WebSocket and keeps sessions and subscriptions alive across connection problems.

## Connection

**Connection**:
The client's link to one server: a secure channel over a WebSocket. A client is either disconnected, connecting, connected or reconnecting.
_Avoid_: socket, channel (when the whole link is meant)

**Connection loss**:
The connection breaking without the client asking for it: the server crashed, restarted or became unreachable.
_Avoid_: disconnect (that is the client's own decision)

**Reconnection**:
The client re-establishing the connection after a connection loss, retrying with increasing delays, and then restoring its sessions.
_Avoid_: retry, recovery

**Giving up**:
The end of a reconnection that ran out of attempts. The client is then disconnected, and its sessions are closed.
_Avoid_: abort, abandon

## Session

**Session**:
The client's context on the server that requests and subscriptions run in. It exists independently of the connection and can outlive a connection loss.

**Session restored**:
A session that is usable again after a reconnection, either moved onto the new connection or re-created on the server with its subscriptions carried over. The application keeps the same session.
_Avoid_: reconnected session, reactivated session

**Closed session**:
A session that is permanently unusable: the application closed it, the client gave up, or it could not be restored. A session the server ended during a connection loss is not closed; it is restored.
_Avoid_: terminated session, dead session

## Subscription

**Subscription**:
A server-side request to report changes of monitored items periodically. It belongs to one session and ends when that session is closed.

**Terminated subscription**:
A subscription that no longer delivers notifications, because it was deleted or its session was closed.
_Avoid_: closed subscription, deleted subscription
