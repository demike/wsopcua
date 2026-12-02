import { vi } from 'vitest';

import { OPCUAClient, UserIdentityInfo } from './opcua_client';
import { ClientSession } from './client_session';
import { repair_client_session } from './reconnection';
import { ActivateSessionResponse } from '../generated/ActivateSessionResponse';
import { ResponseHeader } from '../generated/ResponseHeader';
import { AnonymousIdentityToken } from '../service-session';
import { SignatureData } from '../generated/SignatureData';
import { StatusCodes } from '../constants/raw_status_codes';
import { getSessionUserIdentityInfo, setSessionUserIdentityInfo } from './user_identity';

const JOHN: UserIdentityInfo = { userName: 'john', password: 'john_pw' };

/**
 * an OPCUAClient wired up just far enough to run _activateSession without a
 * transport: token creation and the client signature are stubbed out so that
 * the test only observes *which* identity the client decides to activate with.
 */
function makeClient() {
  const client = new OPCUAClient({});
  (client as any)._secureChannel = { messageBuilder: { _securityPolicy: 'None' } };
  vi.spyOn(client as any, 'computeClientSignature').mockResolvedValue(new SignatureData({}));

  const createUserIdentityToken = vi
    .spyOn(client as any, 'createUserIdentityToken')
    .mockImplementation((...args: any[]) => {
      const callback = args[2] as (err: Error | null, token: unknown) => void;
      callback(null, new AnonymousIdentityToken({}));
    });

  return { client, createUserIdentityToken };
}

function makeSession(client: OPCUAClient, serviceResult = StatusCodes.Good) {
  const session = new ClientSession(client);
  vi.spyOn(session, 'performMessageTransaction').mockImplementation((...args: any[]) => {
    const callback = args[1] as (err: Error | null, response: unknown) => void;
    callback(
      null,
      new ActivateSessionResponse({
        responseHeader: new ResponseHeader({ serviceResult }),
        serverNonce: new Uint8Array(32),
      })
    );
  });
  return session;
}

function activate(client: OPCUAClient, session: ClientSession, options: any) {
  return new Promise<Error | null>((resolve) => {
    (client as any)._activateSession(session, options, (err: Error | null) => resolve(err));
  });
}

/** the identity handed to createUserIdentityToken on the nth activation */
function identityOfCall(spy: ReturnType<typeof vi.spyOn>, index: number) {
  return (spy.mock.calls[index] as unknown[])[1];
}

describe('session identity across re-activation', function () {
  afterEach(function () {
    vi.restoreAllMocks();
  });

  it('should remember the identity a session was activated with', async function () {
    const { client } = makeClient();
    const session = makeSession(client);

    expect(getSessionUserIdentityInfo(session)).toBeUndefined();

    const err = await activate(client, session, { userIdentityInfo: JOHN });

    expect(err).toBeNull();
    expect(getSessionUserIdentityInfo(session)).toEqual(JOHN);
  });

  it('should record an anonymous activation as null rather than leaving it unset', async function () {
    const { client } = makeClient();
    const session = makeSession(client);

    await activate(client, session, null);

    expect(getSessionUserIdentityInfo(session)).toBeNull();
  });

  // A server refuses to move an existing session to a new SecureChannel while
  // the UserTokenType changes:
  //   "Activating a session on a new SecureChannel not allowed with different
  //    UserTokenType"
  // Re-activation therefore has to replay the original identity instead of
  // silently falling back to Anonymous.
  it('should replay the remembered identity when re-activating without an explicit one', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);

    await activate(client, session, { userIdentityInfo: JOHN });
    await activate(client, session, null);

    expect(createUserIdentityToken).toHaveBeenCalledTimes(2);
    expect(identityOfCall(createUserIdentityToken, 1)).toEqual(JOHN);
    expect(getSessionUserIdentityInfo(session)).toEqual(JOHN);
  });

  it('should replay the remembered identity when options carry no userIdentityInfo', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);

    await activate(client, session, { userIdentityInfo: JOHN });
    await activate(client, session, { localeIds: ['en'] });

    expect(identityOfCall(createUserIdentityToken, 1)).toEqual(JOHN);
  });

  it('should go back to anonymous when the identity is explicitly null', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);

    await activate(client, session, { userIdentityInfo: JOHN });
    await activate(client, session, { userIdentityInfo: null });

    expect(identityOfCall(createUserIdentityToken, 1)).toBeNull();
    expect(getSessionUserIdentityInfo(session)).toBeNull();
  });

  it('should keep the previous identity when an activation fails', async function () {
    const { client } = makeClient();
    const session = makeSession(client);

    await activate(client, session, { userIdentityInfo: JOHN });

    // the next activation is rejected by the server
    vi.spyOn(session, 'performMessageTransaction').mockImplementation((...args: any[]) => {
      const callback = args[1] as (err: Error | null, response: unknown) => void;
      callback(
        null,
        new ActivateSessionResponse({
          responseHeader: new ResponseHeader({
            serviceResult: StatusCodes.BadIdentityTokenRejected,
          }),
        })
      );
    });

    const err = await activate(client, session, { userIdentityInfo: null });

    expect(err).toBeInstanceOf(Error);
    expect(getSessionUserIdentityInfo(session)).toEqual(JOHN);
  });
});

describe('reconnection re-activation', function () {
  afterEach(function () {
    vi.restoreAllMocks();
  });

  // _activateSession(session, options, callback): passing the callback as the
  // second argument left `callback` undefined, which tripped the
  // `assert(typeof callback === 'function')` guard and aborted the reconnect
  // before any ActivateSession was sent.
  it('should call _activateSession with an options argument and a callback', function () {
    const { client } = makeClient();
    const session = makeSession(client);
    setSessionUserIdentityInfo(session, JOHN);

    // record the arguments without running the activation itself
    const activateSession = vi
      .spyOn(client as any, '_activateSession')
      .mockImplementation(() => undefined);

    expect(() => repair_client_session(client, session, vi.fn())).not.toThrow();

    expect(activateSession).toHaveBeenCalledTimes(1);
    const [passedSession, options, callback] = activateSession.mock.calls[0];
    expect(passedSession).toBe(session);
    expect(options == null).toBe(true); // "no override": replay the session identity
    expect(typeof callback).toBe('function');
  });

  it('should re-activate a session with the identity it was created with', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);

    // original activation, e.g. at createSession time
    await activate(client, session, { userIdentityInfo: JOHN });

    // the channel broke and the session is repaired on a new SecureChannel
    await new Promise<void>((resolve) => {
      vi.spyOn(client as any, '_activateSession').mockImplementation((...args: any[]) => {
        const [aSession, options] = args;
        // delegate to the real implementation to observe the chosen identity,
        // but swallow its callback: what repair_client_session does afterwards
        // (republish / recreate the session) is out of scope here
        (OPCUAClient.prototype as any)._activateSession.call(client, aSession, options, () =>
          resolve()
        );
      });
      repair_client_session(client, session, vi.fn());
    });

    expect(createUserIdentityToken).toHaveBeenCalledTimes(2);
    expect(identityOfCall(createUserIdentityToken, 1)).toEqual(JOHN);
  });
});

describe('session.userIdentity', function () {
  afterEach(function () {
    vi.restoreAllMocks();
  });

  it('should be undefined while the session has never been activated', function () {
    const { client } = makeClient();
    expect(makeSession(client).userIdentity).toBeUndefined();
  });

  it('should describe a user name identity without its password', async function () {
    const { client } = makeClient();
    const session = makeSession(client);

    await activate(client, session, { userIdentityInfo: JOHN });

    expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });
  });

  it('should describe anonymous and issued identities', async function () {
    const { client } = makeClient();
    const session = makeSession(client);

    await activate(client, session, null);
    expect(session.userIdentity).toEqual({ type: 'anonymous' });

    await activate(client, session, { userIdentityInfo: { tokenData: new Uint8Array([1, 2]) } });
    expect(session.userIdentity).toEqual({ type: 'issued' });
  });

  it('should not keep the credentials on the session object', async function () {
    const { client } = makeClient();
    const session = makeSession(client);

    await activate(client, session, { userIdentityInfo: JOHN });

    const holdsPassword = Object.values(session).some(
      (value) => value && typeof value === 'object' && value.password === 'john_pw'
    );
    expect(holdsPassword).toBe(false);
    expect('userIdentityInfo' in session).toBe(false);
  });

  it('should keep its own copy of the credentials', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);
    const identity = { userName: 'john', password: 'john_pw' };

    await activate(client, session, { userIdentityInfo: identity });
    // the application reuses or clears its object afterwards
    identity.password = '';
    await activate(client, session, null);

    expect(identityOfCall(createUserIdentityToken, 1)).toEqual(JOHN);
  });

  it('should stay readable after the session has been closed', async function () {
    const { client } = makeClient();
    const session = makeSession(client);
    await activate(client, session, { userIdentityInfo: JOHN });

    session.emitCloseEvent(StatusCodes.Good);

    expect(session.closed).toBe(true);
    expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });
  });
});

describe('ActivateSession results', function () {
  afterEach(function () {
    vi.restoreAllMocks();
  });

  it('should treat a Good result other than plain Good as a successful activation', async function () {
    const { client } = makeClient();
    const session = makeSession(client, StatusCodes.GoodCompletesAsynchronously);

    const err = await activate(client, session, { userIdentityInfo: JOHN });

    expect(err).toBeNull();
    expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });
  });

  it('should not treat an Uncertain result as a successful activation', async function () {
    const { client } = makeClient();
    const session = makeSession(client, StatusCodes.Uncertain);

    const err = await activate(client, session, { userIdentityInfo: JOHN });

    expect(err).toBeInstanceOf(Error);
    expect(session.userIdentity).toBeUndefined();
  });

  it('should validate the server nonce of the response and restore the previous client', async function () {
    const { client } = makeClient();
    const previousClient = new OPCUAClient({});
    const session = new ClientSession(previousClient);
    vi.spyOn(session, 'performMessageTransaction').mockImplementation((...args: any[]) =>
      (args[1] as (err: Error | null, response: unknown) => void)(
        null,
        new ActivateSessionResponse({
          responseHeader: new ResponseHeader({ serviceResult: StatusCodes.Good }),
          // too short: a server nonce has at least 32 bytes
          serverNonce: new Uint8Array(8),
        })
      )
    );

    const err = await activate(client, session, { userIdentityInfo: JOHN });

    expect(err?.message).toMatch(/Invalid server Nonce/);
    expect(session.client).toBe(previousClient);
    expect(session.userIdentity).toBeUndefined();
  });
});

describe('user identity tokens', function () {
  afterEach(function () {
    vi.restoreAllMocks();
  });

  function createToken(userIdentityInfo: unknown) {
    const client = new OPCUAClient({});
    const session = new ClientSession(client);
    return new Promise<Error | null>((resolve) =>
      (client as any).createUserIdentityToken(session, userIdentityInfo, (err: Error | null) =>
        resolve(err)
      )
    );
  }

  it('should reject an X509 identity instead of activating anonymously', async function () {
    const err = await createToken({ certificateData: new Uint8Array([1, 2, 3]) });
    expect(err?.message).toMatch(/X509 user identities are not supported/);
  });

  it('should not log the password of an invalid identity', async function () {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const err = await createToken({ password: 'top-secret' });

    expect(err?.message).toMatch(/Invalid userIdentityToken with the fields password/);
    expect(err?.message).not.toMatch(/top-secret/);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/top-secret/);
  });
});

describe('session.changeIdentity', function () {
  afterEach(function () {
    vi.restoreAllMocks();
  });

  it('should activate the session with the new identity', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);
    await activate(client, session, { userIdentityInfo: JOHN });

    await session.changeIdentityP({ userName: 'jane', password: 'jane_pw' });

    expect(identityOfCall(createUserIdentityToken, 1)).toEqual({
      userName: 'jane',
      password: 'jane_pw',
    });
    expect(session.userIdentity).toEqual({ type: 'userName', userName: 'jane' });
  });

  it('should activate the same user again like any other identity', async function () {
    const { client, createUserIdentityToken } = makeClient();
    const session = makeSession(client);
    await activate(client, session, { userIdentityInfo: JOHN });

    await session.changeIdentityP(JOHN);

    expect(createUserIdentityToken).toHaveBeenCalledTimes(2);
    expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });
  });

  it('should reject and keep the previous identity when the server refuses the new one', async function () {
    const { client } = makeClient();
    const session = makeSession(client);
    await activate(client, session, { userIdentityInfo: JOHN });
    vi.spyOn(session, 'performMessageTransaction').mockImplementation((...args: any[]) =>
      (args[1] as (err: Error | null, response: unknown) => void)(
        null,
        new ActivateSessionResponse({
          responseHeader: new ResponseHeader({ serviceResult: StatusCodes.BadUserAccessDenied }),
        })
      )
    );

    await expect(session.changeIdentityP({ userName: 'jane', password: 'x' })).rejects.toThrow(
      /BadUserAccessDenied/
    );
    expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });
  });

  it('should reject when the session is not attached to a client', async function () {
    const { client } = makeClient();
    const session = makeSession(client);
    session.client = null;

    await expect(session.changeIdentityP(JOHN)).rejects.toThrow(/not attached to a client/);
  });
});
