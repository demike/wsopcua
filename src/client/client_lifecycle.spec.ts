import 'setimmediate';
import { vi } from 'vitest';

import { OPCUAClient } from './opcua_client';
import { OPCUAClientBase } from './client_base';
import { ClientSession } from './client_session';
import { ClientSubscription } from './ClientSubscription';
import { EventEmitter } from '../eventemitter';
import { StatusCodes } from '../constants/raw_status_codes';
import { OPCUAClientOptions } from '../common/client_options';

/** a stand-in for the secure channel: only its events and dispose() are used here */
class FakeSecureChannel extends EventEmitter<any> {
  public dispose = vi.fn();
  public isValid = () => true;
  public isOpened = () => true;
}

interface Fixture {
  client: OPCUAClient;
  channel: FakeSecureChannel;
  session: ClientSession;
  subscription: ClientSubscription;
  /** the callback of the pending reconnection attempt, once the connection has been lost */
  recreate: Promise<(err?: Error | null) => void>;
}

/**
 * a client that is connected through a fake secure channel, with one session and one active
 * subscription; reconnection attempts are held so the test decides how they end
 */
async function makeConnectedClient(options: OPCUAClientOptions = {}): Promise<Fixture> {
  const client = new OPCUAClient({
    connectionStrategy: { maxRetry: 5, initialDelay: 10, maxDelay: 10 },
    ...options,
  });
  const channel = new FakeSecureChannel();
  (client as any)._secureChannel = channel;
  (client as any)._state = 'connected';
  (OPCUAClientBase as any)._install_secure_channel_event_handlers(client, channel);

  let resolveRecreate!: (cb: (err?: Error | null) => void) => void;
  const recreate = new Promise<(err?: Error | null) => void>((r) => (resolveRecreate = r));
  vi.spyOn(client as any, '_recreate_secure_channel').mockImplementation((...args: any[]) => {
    (client as any)._secureChannel = null;
    resolveRecreate(args[0]);
  });

  const session = new ClientSession(client);
  (client as any)._addSession(session);

  // an active subscription of the session; its CreateSubscription request is never answered
  const createSubscription = vi
    .spyOn(session, 'createSubscription')
    .mockImplementation(() => undefined);
  const subscription = new ClientSubscription(session, {});
  // the request is sent from a setImmediate: let it go out while the spy is installed
  await vi.waitFor(() => expect(createSubscription).toHaveBeenCalled());
  (subscription as any)._state = 'active';
  (subscription as any)._subscriptionId = 7;
  (session.getPublishEngine() as any).subscriptionMap[7] = subscription;

  return { client, channel, session, subscription, recreate };
}

function nextClose(client: OPCUAClient) {
  return new Promise<Error | null | undefined>((resolve) => client.once('close', resolve));
}

describe('OPCUAClient connection state', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is disconnected initially', () => {
    const client = new OPCUAClient({});

    expect(client.state).toBe('disconnected');
    expect(client.connected).toBe(false);
  });

  it('is connecting while connect() runs and connected once it succeeds', async () => {
    const client = new OPCUAClient({});
    let complete!: (err?: Error | null) => void;
    vi.spyOn(client as any, '_internal_create_secure_channel').mockImplementation(
      (...args: any[]) => (complete = args[0])
    );

    const connected = client.connectP('ws://localhost:4444');
    expect(client.state).toBe('connecting');
    expect(client.connected).toBe(false);

    complete(null);
    await connected;

    expect(client.state).toBe('connected');
    expect(client.connected).toBe(true);
  });

  it('is disconnected again when connect() fails', async () => {
    const client = new OPCUAClient({});
    vi.spyOn(client as any, '_internal_create_secure_channel').mockImplementation(
      (...args: any[]) => args[0](new Error('cannot connect'))
    );

    await expect(client.connectP('ws://localhost:4444')).rejects.toThrow('cannot connect');

    expect(client.state).toBe('disconnected');
  });

  it('is reconnecting until the connection is back and its sessions are repaired', async () => {
    const f = await makeConnectedClient();
    let sessionsRepaired!: (err?: Error | null) => void;
    vi.spyOn(f.client as any, '_on_connection_reestablished').mockImplementation(
      (...args: any[]) => (sessionsRepaired = args[0])
    );
    const reestablished = vi.fn();
    f.client.on('connection_reestablished', reestablished);

    f.channel.emit('close', new Error('connection break'));
    expect(f.client.state).toBe('reconnecting');
    expect(f.client.connected).toBe(false);

    (await f.recreate)(null);
    // the channel is back, the sessions are still being repaired
    expect(f.client.state).toBe('reconnecting');
    expect(reestablished).not.toHaveBeenCalled();

    sessionsRepaired(null);
    expect(f.client.state).toBe('connected');
    expect(reestablished).toHaveBeenCalledTimes(1);
  });

  it('does not report the connection as re-established when disconnect() ran during the repair', async () => {
    const f = await makeConnectedClient({ keepPendingSessionsOnDisconnect: true });
    let sessionsRepaired!: (err?: Error | null) => void;
    vi.spyOn(f.client as any, '_on_connection_reestablished').mockImplementation(
      (...args: any[]) => (sessionsRepaired = args[0])
    );
    const reestablished = vi.fn();
    f.client.on('connection_reestablished', reestablished);

    f.channel.emit('close', new Error('connection break'));
    (await f.recreate)(null);
    await f.client.disconnectP();
    sessionsRepaired(null);

    expect(f.client.state).toBe('disconnected');
    expect(reestablished).not.toHaveBeenCalled();
  });

  it('emits close without an error and is disconnected after disconnect()', async () => {
    const f = await makeConnectedClient({ keepPendingSessionsOnDisconnect: true });
    (f.client as any)._secureChannel = null;
    const closed = nextClose(f.client);

    await f.client.disconnectP();

    expect(await closed).toBeUndefined();
    expect(f.client.state).toBe('disconnected');
  });
});

describe('OPCUAClient giving up', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('closes its sessions and terminates their subscriptions when the reconnection gives up', async () => {
    const f = await makeConnectedClient();
    const sessionClosed = vi.fn();
    f.session.on('session_closed', sessionClosed);
    const terminated = vi.fn();
    f.subscription.on('terminated', terminated);
    const closed = nextClose(f.client);

    f.channel.emit('close', new Error('connection break'));
    const reason = new Error('Connection abandoned');
    (await f.recreate)(reason);

    expect(await closed).toBe(reason);
    expect(f.client.state).toBe('disconnected');
    expect(f.client.sessions).toHaveLength(0);
    expect(f.session.closed).toBe(true);
    expect(f.session.hasBeenClosed()).toBe(true);
    expect(sessionClosed).toHaveBeenCalledTimes(1);
    expect(sessionClosed).toHaveBeenCalledWith(StatusCodes.BadConnectionClosed);
    expect(f.subscription.state).toBe('terminated');
    expect(terminated).toHaveBeenCalledTimes(1);
  });

  it('only detaches its sessions when giving up with keepPendingSessionsOnDisconnect', async () => {
    const f = await makeConnectedClient({ keepPendingSessionsOnDisconnect: true });
    const sessionClosed = vi.fn();
    f.session.on('session_closed', sessionClosed);
    const closed = nextClose(f.client);

    f.channel.emit('close', new Error('connection break'));
    (await f.recreate)(new Error('Connection abandoned'));
    await closed;

    expect(f.client.sessions).toHaveLength(0);
    expect(f.session.client).toBeNull();
    expect(f.session.closed).toBe(false);
    expect(sessionClosed).not.toHaveBeenCalled();
    expect(f.subscription.state).toBe('active');
  });

  it('gives up right away when the connection is lost and no reconnection is configured', async () => {
    const f = await makeConnectedClient({
      connectionStrategy: { maxRetry: 0, initialDelay: 10, maxDelay: 10 },
    });
    const closed = nextClose(f.client);

    const reason = new Error('connection break');
    f.channel.emit('close', reason);

    expect(await closed).toBe(reason);
    expect(f.client.state).toBe('disconnected');
    expect(f.session.closed).toBe(true);
    expect((f.client as any)._recreate_secure_channel).not.toHaveBeenCalled();
  });

  it('gives up when the server closes the connection', async () => {
    const f = await makeConnectedClient();
    const closed = nextClose(f.client);

    f.channel.emit('close');

    expect((await closed)?.message).toMatch(/closed by the server/);
    expect(f.session.closed).toBe(true);
    expect((f.client as any)._recreate_secure_channel).not.toHaveBeenCalled();
  });

  it('does not give up a second time after disconnect() ended the reconnection', async () => {
    const f = await makeConnectedClient();
    const close = vi.fn();
    f.client.on('close', close);

    f.channel.emit('close', new Error('connection break'));
    const recreateCallback = await f.recreate;
    await f.client.disconnectP();
    // the cancelled reconnection reports its failure only now
    recreateCallback(new Error('Connection abandoned'));

    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(undefined);
    expect(f.client.state).toBe('disconnected');
  });
});

describe('ClientSession closed state', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is closed exactly when session_closed has been emitted', async () => {
    const f = await makeConnectedClient();
    let closedWhenEmitted: boolean | undefined;
    f.session.on('session_closed', () => (closedWhenEmitted = f.session.closed));

    expect(f.session.closed).toBe(false);
    expect(f.session.hasBeenClosed()).toBe(false);
    f.session.emitCloseEvent(StatusCodes.BadSessionClosed);

    expect(closedWhenEmitted).toBe(true);
    expect(f.session.closed).toBe(true);
    expect(f.session.hasBeenClosed()).toBe(true);
  });

  it('is not closed when it is only detached from its client', async () => {
    const f = await makeConnectedClient();

    (f.client as any)._removeSession(f.session);

    expect(f.session.client).toBeNull();
    expect(f.session.closed).toBe(false);
    expect(f.session.hasBeenClosed()).toBe(false);
  });

  it('fails a subscription whose session is closed before its creation request is sent', async () => {
    const f = await makeConnectedClient();
    const subscription = new ClientSubscription(f.session, {});
    const failed = new Promise<Error>((resolve) => subscription.on('create_failed', resolve));

    // in the same tick: the deferred CreateSubscription request has not been sent yet
    f.session._closeLocally(StatusCodes.BadConnectionClosed);

    expect((await failed).message).toMatch(/session has been closed/);
    expect(subscription.state).toBe('failed');
  });

  it('terminates its subscriptions when it is closed by the application', async () => {
    const f = await makeConnectedClient();
    vi.spyOn(f.client as any, '_closeSession').mockImplementation((...args: any[]) =>
      args[2](null)
    );
    const terminated = vi.fn();
    f.subscription.on('terminated', terminated);

    await f.session.closeP(true);

    expect(f.subscription.state).toBe('terminated');
    expect(terminated).toHaveBeenCalledTimes(1);
  });
});
