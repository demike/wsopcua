import 'setimmediate';
import type { MockInstance } from 'vitest';
import { ClientSession } from './client_session';
import { ClientSubscription } from './ClientSubscription';
import { ClientSidePublishEngine } from './client_publish_engine';
import { AttributeIds } from '../constants';
import { NodeId } from '../basic-types';
import { NodeIdType } from '../generated/NodeIdType';
import { ReadValueId } from '../generated/ReadValueId';
import { CreateSubscriptionResponse } from '../service-subscription';

/* global describe, it, expect, vi */

// The session is built on a bare prototype; only the CreateSubscription round trip is stubbed.

type CreateSubscriptionCallback = (
  err: Error | null,
  response?: CreateSubscriptionResponse
) => void;

interface Fixture {
  session: ClientSession;
  engine: ClientSidePublishEngine;
  registerSubscription: MockInstance;
  deleteSubscriptions: MockInstance;
  /** resolves once the constructor's deferred CreateSubscription request has been sent */
  requestSent: () => Promise<void>;
  /** waits for the CreateSubscription request, then completes it */
  respond: (err: Error | null, subscriptionId?: number) => Promise<void>;
}

function makeFixture(): Fixture {
  const session = Object.create(ClientSession.prototype) as ClientSession;
  const engine = Object.create(ClientSidePublishEngine.prototype) as ClientSidePublishEngine;
  (engine as any)._session = session;
  (session as any)._publishEngine = engine;
  const registerSubscription = vi
    .spyOn(engine, 'registerSubscription')
    .mockImplementation(() => {});
  vi.spyOn(engine, 'unregisterSubscription').mockImplementation(() => {});
  const deleteSubscriptions = vi.spyOn(session, 'deleteSubscriptions').mockImplementation(((
    _request: any,
    callback: any
  ) => {
    callback(null);
  }) as any);

  let pending: CreateSubscriptionCallback | undefined;
  vi.spyOn(session, 'createSubscription').mockImplementation((_request: any, callback: any) => {
    pending = callback;
  });

  // the request is sent from a setImmediate; wait for it instead of guessing how many ticks it takes
  const requestSent = () =>
    vi.waitFor(() => {
      if (!pending) {
        throw new Error('no CreateSubscription request has been sent yet');
      }
    });

  const respond = async (err: Error | null, subscriptionId = 42) => {
    await requestSent();
    const callback = pending!;
    pending = undefined;
    if (err) {
      callback(err);
    } else {
      callback(
        null,
        new CreateSubscriptionResponse({
          subscriptionId,
          revisedPublishingInterval: 100,
          revisedLifetimeCount: 60,
          revisedMaxKeepAliveCount: 10,
        })
      );
    }
  };

  return { session, engine, registerSubscription, deleteSubscriptions, requestSent, respond };
}

/** lets already scheduled callbacks (e.g. deferred events) run */
function flush(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

const itemToMonitor = new ReadValueId({
  nodeId: new NodeId(NodeIdType.Numeric, 2258, 0),
  attributeId: AttributeIds.Value,
});

describe('ClientSubscription creation', function () {
  it('emits create_failed (and not started) when CreateSubscription fails', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const started = vi.fn();
    const internalError = vi.fn();
    const failed = new Promise<Error>((resolve) => subscription.on('create_failed', resolve));
    subscription.on('started', started);
    subscription.on('internal_error', internalError);

    const error = new Error('BadTooManySubscriptions');
    await f.respond(error);

    expect(await failed).toBe(error);
    expect(subscription.state).toBe('failed');
    expect(subscription.subscriptionId).toBeUndefined();
    expect(subscription.isActive()).toBe(false);
    expect(started).not.toHaveBeenCalled();
    expect(internalError).toHaveBeenCalledWith(error);
  });

  it('emits started when CreateSubscription succeeds', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const started = new Promise<number>((resolve) => subscription.on('started', resolve));

    expect(subscription.state).toBe('pending');
    expect(subscription.subscriptionId).toBeUndefined();

    await f.respond(null, 7);

    expect(await started).toBe(7);
    expect(subscription.state).toBe('active');
    expect(subscription.subscriptionId).toBe(7);
    expect(subscription.isActive()).toBe(true);
  });

  it('keeps its subscription id when terminated', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const started = new Promise<number>((resolve) => subscription.on('started', resolve));
    await f.respond(null, 7);
    await started;

    await subscription.terminateP();

    expect(subscription.state).toBe('terminated');
    expect(subscription.subscriptionId).toBe(7);
    expect(subscription.isActive()).toBe(false);
    expect(f.deleteSubscriptions).toHaveBeenCalledWith(
      { subscriptionIds: [7] },
      expect.any(Function)
    );
  });

  it('fails a monitor() call on a terminated subscription', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const started = new Promise<number>((resolve) => subscription.on('started', resolve));
    await f.respond(null, 7);
    await started;
    await subscription.terminateP();

    await expect(
      subscription.monitorP(itemToMonitor, { samplingInterval: 100 }, 0)
    ).rejects.toThrow(/subscription has been deleted/);
  });

  it('fails a pending monitor() call instead of waiting forever', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const monitored = subscription.monitorP(itemToMonitor, { samplingInterval: 100 }, 0);

    const error = new Error('BadSessionClosed');
    await f.respond(error);

    await expect(monitored).rejects.toThrow(/subscription could not be created: BadSessionClosed/);
    await expect(monitored).rejects.toMatchObject({ cause: error });
  });

  it('fails a monitor() call issued after the creation failed', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    await f.respond(new Error('BadSessionClosed'));

    await expect(
      subscription.monitorP(itemToMonitor, { samplingInterval: 100 }, 0)
    ).rejects.toThrow(/subscription could not be created/);
  });

  it('can be terminated after the creation failed', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    await f.respond(new Error('BadSessionClosed'));

    await subscription.terminateP();
    expect(subscription.state).toBe('terminated');
    expect(subscription.subscriptionId).toBeUndefined();
  });

  it('does not emit create_failed when terminated while the request was in flight', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const failed = vi.fn();
    subscription.on('create_failed', failed);

    await f.requestSent();
    await subscription.terminateP();
    await f.respond(new Error('BadSessionClosed'));
    await flush();

    expect(failed).not.toHaveBeenCalled();
    expect(subscription.state).toBe('terminated');
  });

  it('deletes a subscription the server created after it was terminated', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const started = vi.fn();
    subscription.on('started', started);

    await f.requestSent();
    await subscription.terminateP();
    await f.respond(null, 11);
    await flush();

    expect(subscription.state).toBe('terminated');
    expect(subscription.subscriptionId).toBeUndefined();
    expect(started).not.toHaveBeenCalled();
    expect(f.registerSubscription).not.toHaveBeenCalled();
    expect(f.deleteSubscriptions).toHaveBeenCalledWith(
      { subscriptionIds: [11] },
      expect.any(Function)
    );
  });

  it('deletes a subscription the server created before the terminated event was emitted', async function () {
    const f = makeFixture();
    const subscription = new ClientSubscription(f.session, {});
    const started = vi.fn();
    subscription.on('started', started);

    await f.requestSent();
    // the 'terminated' event is deferred; the server answers before it is emitted
    const terminated = subscription.terminateP();
    await f.respond(null, 12);
    await terminated;
    await flush();

    expect(subscription.state).toBe('terminated');
    expect(started).not.toHaveBeenCalled();
    expect(f.registerSubscription).not.toHaveBeenCalled();
    expect(f.deleteSubscriptions).toHaveBeenCalledWith(
      { subscriptionIds: [12] },
      expect.any(Function)
    );
  });

  describe('createP', function () {
    it('resolves with the started subscription', async function () {
      const f = makeFixture();
      const created = ClientSubscription.createP(f.session, {});

      await f.respond(null, 9);

      const subscription = await created;
      expect(subscription).toBeInstanceOf(ClientSubscription);
      expect(subscription.subscriptionId).toBe(9);
    });

    it('rejects with the error of a failed creation', async function () {
      const f = makeFixture();
      const created = ClientSubscription.createP(f.session, {});

      const error = new Error('BadTooManySubscriptions');
      await f.respond(error);

      await expect(created).rejects.toBe(error);
    });
  });

  describe('create', function () {
    it('calls back with the started subscription', async function () {
      const f = makeFixture();
      const callback = vi.fn();
      const returned = ClientSubscription.create(f.session, {}, callback);

      await f.respond(null, 3);
      await flush();

      expect(callback).toHaveBeenCalledWith(null, returned);
    });

    it('calls back with an error when terminated before the creation completed', async function () {
      const f = makeFixture();
      const callback = vi.fn();
      const subscription = ClientSubscription.create(f.session, {}, callback);

      await subscription.terminateP();

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0][0]).toBeInstanceOf(Error);
    });
  });
});
