import { vi } from 'vitest';

import { OPCUAClient } from './opcua_client';
import { ClientSession } from './client_session';
import { repair_client_session, repair_client_sessions } from './reconnection';
import { StatusCodes } from '../constants/raw_status_codes';
import { StatusCode } from '../basic-types/status_code';
import { ActivateSessionRequest } from '../generated/ActivateSessionRequest';
import { CreateSessionRequest } from '../generated/CreateSessionRequest';
import { CloseSessionRequest } from '../generated/CloseSessionRequest';

type Cb = (err?: Error | null) => void;

/**
 * a session whose publish engine is stubbed so that the republish step of the
 * repair completes synchronously with the given error (or success).
 */
function makeSession(client: OPCUAClient, republishError: Error | null = null) {
  const session = new ClientSession(client);
  const publishEngine = session.getPublishEngine();
  vi.spyOn(publishEngine, 'republish').mockImplementation((cb: Cb) => cb(republishError));
  vi.spyOn(session, 'resumePublishEngine').mockImplementation(() => undefined);
  return session;
}

function repair(client: OPCUAClient, session: ClientSession) {
  return new Promise<Error | null | undefined>((resolve) =>
    repair_client_session(client, session, (err) => resolve(err))
  );
}

describe('session_restored event', function () {
  it('is emitted when the existing session could be re-activated', async () => {
    const client = new OPCUAClient({});
    const session = makeSession(client);
    vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) =>
      (args[2] as Cb)(null)
    );

    const onRestored = vi.fn();
    session.on('session_restored', onRestored);

    const err = await repair(client, session);

    expect(err).toBeFalsy();
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('is emitted when the session had to be re-created', async () => {
    const client = new OPCUAClient({});
    const session = makeSession(client);
    // first activation (of the old session) fails, the one after re-creation succeeds
    vi.spyOn(client as any, '_activateSession')
      .mockImplementationOnce((...args: any[]) => (args[2] as Cb)(new Error('BadSessionIdInvalid')))
      .mockImplementation((...args: any[]) => (args[2] as Cb)(null));
    vi.spyOn(client as any, '__createSession_step2').mockImplementation((...args: any[]) =>
      (args[1] as (err: Error | null, s: ClientSession) => void)(null, session)
    );

    const onRestored = vi.fn();
    session.on('session_restored', onRestored);

    const err = await repair(client, session);

    expect(err).toBeFalsy();
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('is not emitted when the repair fails', async () => {
    const client = new OPCUAClient({});
    const session = makeSession(client, new Error('republish failed'));
    vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) =>
      (args[2] as Cb)(null)
    );

    const onRestored = vi.fn();
    session.on('session_restored', onRestored);

    const err = await repair(client, session);

    expect(err).toBeTruthy();
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('is not emitted when the session could not be re-created', async () => {
    const client = new OPCUAClient({});
    const session = makeSession(client);
    vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) =>
      (args[2] as Cb)(new Error('BadSessionIdInvalid'))
    );
    vi.spyOn(client as any, '__createSession_step2').mockImplementation((...args: any[]) =>
      (args[1] as (err: Error | null) => void)(new Error('BadTooManySessions'))
    );

    const onRestored = vi.fn();
    session.on('session_restored', onRestored);

    const err = await repair(client, session);

    expect(err?.message).toMatch(/BadTooManySessions/);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('is not emitted when the session has been closed by the time the repair completes', async () => {
    const client = new OPCUAClient({});
    const session = makeSession(client);
    vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) =>
      (args[2] as Cb)(null)
    );
    // the user closes the session while its publish engine is being resumed
    vi.spyOn(session, 'resumePublishEngine').mockImplementation(() => {
      (session as any)._closed = true;
    });

    const onRestored = vi.fn();
    session.on('session_restored', onRestored);

    const err = await repair(client, session);

    expect(err).toBeFalsy();
    expect(session.hasBeenClosed()).toBe(true);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('still completes the repair when a listener throws', async () => {
    const client = new OPCUAClient({});
    const session = makeSession(client);
    vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) =>
      (args[2] as Cb)(null)
    );
    // ClientSession re-throws listener errors in a microtask; capture it instead of failing the run
    const tasks: VoidFunction[] = [];
    const queueMicrotask = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((task) => tasks.push(task) && undefined);

    const listenerError = new Error('listener failure');
    session.on('session_restored', () => {
      throw listenerError;
    });

    try {
      const err = await repair(client, session);

      expect(err).toBeFalsy();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toThrow(listenerError);
    } finally {
      queueMicrotask.mockRestore();
    }
  });
});

describe('session repair', function () {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** a client whose secure channel is open, with the given sessions */
  function connectedClient(sessionCount: number) {
    const client = new OPCUAClient({});
    (client as any)._secureChannel = { isOpened: () => true, isValid: () => true };
    (client as any)._state = 'connected';
    const sessions = Array.from({ length: sessionCount }, () => {
      const session = makeSession(client);
      (client as any)._addSession(session);
      return session;
    });
    return { client, sessions };
  }

  /** an error as reported for a service fault, carrying the service result */
  function serviceFault(statusCode: StatusCode) {
    return Object.assign(new Error('serviceResult = ' + statusCode.name), {
      response: { responseHeader: { serviceResult: statusCode } },
    });
  }

  function failRecreation(client: OPCUAClient, failing: ClientSession, err: Error) {
    vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) =>
      (args[2] as Cb)(args[0] === failing ? new Error('BadSessionIdInvalid') : null)
    );
    vi.spyOn(client as any, '__createSession_step2').mockImplementation((...args: any[]) =>
      (args[1] as (err: Error | null) => void)(err)
    );
  }

  it('runs one repair at a time per session', async () => {
    const { client, sessions } = connectedClient(1);
    const [session] = sessions;
    let activated!: Cb;
    const activateSession = vi
      .spyOn(client as any, '_activateSession')
      .mockImplementation((...args: any[]) => (activated = args[2] as Cb));
    const onRestored = vi.fn();
    session.on('session_restored', onRestored);

    const first = repair(client, session);
    const second = repair(client, session);
    activated(null);

    expect(await first).toBeFalsy();
    expect(await second).toBeFalsy();
    expect(activateSession).toHaveBeenCalledTimes(1);
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('closes only the session that cannot be restored while the connection is up', async () => {
    const { client, sessions } = connectedClient(2);
    const [lost, restored] = sessions;
    failRecreation(client, lost, serviceFault(StatusCodes.BadTooManySessions));
    const lostClosed = vi.fn();
    lost.on('session_closed', lostClosed);
    const restoredEvent = vi.fn();
    restored.on('session_restored', restoredEvent);

    const err = await new Promise<Error | null | undefined>((resolve) =>
      repair_client_sessions(client, resolve)
    );

    expect(err).toBeFalsy();
    expect(lost.closed).toBe(true);
    expect(lostClosed).toHaveBeenCalledWith(StatusCodes.BadTooManySessions);
    expect(client.sessions).toEqual([restored]);
    expect(restored.closed).toBe(false);
    expect(restoredEvent).toHaveBeenCalledTimes(1);
  });

  it('closes a session that cannot be restored with BadSessionIdInvalid when the server gave no status', async () => {
    const { client, sessions } = connectedClient(1);
    const [session] = sessions;
    failRecreation(client, session, new Error('no answer'));
    const closed = vi.fn();
    session.on('session_closed', closed);

    await repair(client, session);

    expect(closed).toHaveBeenCalledWith(StatusCodes.BadSessionIdInvalid);
  });

  it('leaves the session to the reconnection when the repair fails because the connection is gone', async () => {
    const { client, sessions } = connectedClient(1);
    const [session] = sessions;
    failRecreation(client, session, new Error('Invalid Channel'));
    (client as any)._secureChannel = null;
    const closed = vi.fn();
    session.on('session_closed', closed);

    const err = await repair(client, session);

    expect(err).toBeTruthy();
    expect(session.closed).toBe(false);
    expect(client.sessions).toEqual([session]);
    expect(closed).not.toHaveBeenCalled();
  });

  describe('when a request shows that the server ended the session', function () {
    /** the server answers every request with the given service fault */
    function failReads(session: ClientSession, message: string) {
      vi.spyOn(session.client!, 'performMessageTransaction').mockImplementation((...args: any[]) =>
        (args[1] as (err: Error) => void)(new Error(message))
      );
    }

    function read(session: ClientSession) {
      return new Promise<Error | null | undefined>((resolve) =>
        session.readVariableValue('i=2258', (err) => resolve(err))
      );
    }

    it.each(['BadSessionClosed', 'BadSessionIdInvalid'])(
      'does not close the session on %s but restores it',
      async (statusName) => {
        const { client, sessions } = connectedClient(1);
        const [session] = sessions;
        failReads(session, 'serviceResult = ' + statusName);
        const activateSession = vi
          .spyOn(client as any, '_activateSession')
          .mockImplementation((...args: any[]) => (args[2] as Cb)(null));
        const closed = vi.fn();
        session.on('session_closed', closed);
        const restored = new Promise<void>((resolve) => session.on('session_restored', resolve));

        const err = await read(session);
        await restored;

        expect(err?.message).toMatch(statusName);
        expect(session.closed).toBe(false);
        expect(closed).not.toHaveBeenCalled();
        expect(activateSession).toHaveBeenCalledTimes(1);
      }
    );

    it('does not start a repair when the session management requests themselves fail', async () => {
      const { client, sessions } = connectedClient(1);
      const [session] = sessions;
      failReads(session, 'serviceResult = BadSessionIdInvalid');
      const ended = vi.spyOn(client, '_on_session_ended_by_server');

      for (const request of [
        new ActivateSessionRequest({}),
        new CreateSessionRequest({}),
        new CloseSessionRequest({}),
      ]) {
        await new Promise((resolve) => session.performMessageTransaction(request, resolve));
      }

      expect(ended).not.toHaveBeenCalled();
    });

    it('leaves the session to the reconnection while the client is reconnecting', async () => {
      const { client, sessions } = connectedClient(1);
      const [session] = sessions;
      (client as any)._state = 'reconnecting';
      failReads(session, 'serviceResult = BadSessionClosed');
      const activateSession = vi.spyOn(client as any, '_activateSession');

      await read(session);
      await new Promise((resolve) => window.setImmediate(resolve));

      expect(session.closed).toBe(false);
      expect(activateSession).not.toHaveBeenCalled();
    });
  });
});
