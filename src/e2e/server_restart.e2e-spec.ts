import { vi } from 'vitest';

import {
  DEFAULT_CLIENT_OPTIONS,
  getE2ETestController,
  OPCUA_TEST_SERVER_URI,
} from './utils/test_server_controller';
import { OPCUAClient } from '../client/opcua_client';
import { ClientSubscription } from '../client/ClientSubscription';
import { ReadValueId, TimestampsToReturn } from '../generated';
import { AttributeIds } from '../constants';
import { VariableIds } from '../constants/VariableIds';
import { coerceNodeId } from '../nodeid/nodeid';

// OPC UA Part 4 §6.7: after a server restart the client re-creates its session on the new
// server instance and carries its subscriptions over.
// See documentation/adr/0002-server-ended-sessions-are-restored.md
describe('server restart', () => {
  const controller = getE2ETestController();
  let client: OPCUAClient | undefined;

  beforeAll(async () => {
    await controller.startTestServer();
  });

  afterAll(async () => {
    await client?.disconnectP();
    // leave a fresh test server for the next spec file
    await controller.startTestServer();
  });

  it('restores the session and its subscription on the restarted server', async () => {
    client = new OPCUAClient({
      ...DEFAULT_CLIENT_OPTIONS,
      connectionStrategy: {
        maxRetry: 60,
        initialDelay: 200,
        maxDelay: 1000,
        randomisationFactor: 0,
      },
      keepSessionAlive: true,
      requestedSessionTimeout: 10000,
    });
    await client.connectP(OPCUA_TEST_SERVER_URI);
    const session = await client.createSessionP(null);
    const subscription = await ClientSubscription.createP(session, {
      requestedPublishingInterval: 100,
      requestedLifetimeCount: 600,
      requestedMaxKeepAliveCount: 10,
      maxNotificationsPerPublish: 100,
      publishingEnabled: true,
      priority: 1,
    });
    const item = await subscription.monitorP(
      new ReadValueId({
        nodeId: coerceNodeId(VariableIds.Server_ServerStatus_CurrentTime),
        attributeId: AttributeIds.Value,
      }),
      { samplingInterval: 100, discardOldest: true, queueSize: 1 },
      TimestampsToReturn.Both
    );
    let notifications = 0;
    item.on('changed', () => notifications++);
    await vi.waitFor(() => expect(notifications).toBeGreaterThan(0), { timeout: 5000 });

    const events: string[] = [];
    session.on('session_closed', () => events.push('session_closed'));
    session.on('session_restored', () => events.push('session_restored'));
    client.on('connection_reestablished', () => events.push('connection_reestablished'));
    client.on('close', () => events.push('close'));
    const sessionId = session.sessionId?.toString();

    await controller.simulateServerRestart(2000);

    await vi.waitFor(() => expect(events).toContain('connection_reestablished'), {
      timeout: 30000,
      interval: 200,
    });
    // the session has been restored before the connection is reported as re-established
    expect(events).toEqual(['session_restored', 'connection_reestablished']);
    expect(client.state).toBe('connected');
    expect(client.sessions).toEqual([session]);
    expect(session.closed).toBe(false);
    // a new session on the new server instance
    expect(session.sessionId?.toString()).not.toBe(sessionId);
    expect(subscription.state).toBe('active');

    // the restored session is usable, and the subscription reports again
    const { value: dataValue } = await session.readVariableValueP(
      coerceNodeId(VariableIds.Server_ServerStatus_CurrentTime)
    );
    expect(dataValue.value?.value).toBeInstanceOf(Date);
    const before = notifications;
    await vi.waitFor(() => expect(notifications).toBeGreaterThan(before), { timeout: 5000 });
  }, 60000);
});
