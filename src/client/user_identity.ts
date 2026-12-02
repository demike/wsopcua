/* eslint-disable @typescript-eslint/no-empty-interface */
import type { ClientSession } from './client_session';
import type { IX509IdentityToken } from '../generated/X509IdentityToken';

/**
 * the credentials a session is activated with (OPC UA Part 4 §7.41 UserIdentityToken):
 * anonymous, a user name with password, an issued token, or (not supported) an X509 certificate
 */
export interface UserIdentityInfoUserName {
  userName: string;
  password: string;
}

export interface UserIdentityInfoIssued {
  tokenData: Uint8Array;
}

export interface UserIdentityInfoX509 extends IX509IdentityToken {}
export interface UserIdentityInfoAnonymous {}

export type UserIdentityInfo = Partial<
  | UserIdentityInfoAnonymous
  | UserIdentityInfoX509
  | UserIdentityInfoUserName
  | UserIdentityInfoIssued
>;

/**
 * the user a session acts on behalf of, without secrets (no password, no token data)
 */
export type UserIdentity =
  | { type: 'anonymous' }
  | { type: 'userName'; userName: string }
  | { type: 'issued' };

export function isAnonymous(
  userIdentityInfo: UserIdentityInfo
): userIdentityInfo is UserIdentityInfoAnonymous {
  return (
    !userIdentityInfo ||
    (!(userIdentityInfo as Partial<UserIdentityInfoUserName>).userName &&
      !(userIdentityInfo as Partial<UserIdentityInfoUserName>).password &&
      !(userIdentityInfo as Partial<UserIdentityInfoIssued>).tokenData)
  );
}

export function isUserNamePassword(
  userIdentityInfo: UserIdentityInfo
): userIdentityInfo is UserIdentityInfoUserName {
  const res =
    (userIdentityInfo as Partial<UserIdentityInfoUserName>).userName !== undefined &&
    (userIdentityInfo as Partial<UserIdentityInfoUserName>).password !== undefined;
  return res;
}

export function isIssued(
  userIdentityInfo: UserIdentityInfo
): userIdentityInfo is UserIdentityInfoIssued {
  const res = (userIdentityInfo as Partial<UserIdentityInfoIssued>).tokenData !== undefined;

  return res;
}

export function isX509(
  userIdentityInfo: UserIdentityInfo
): userIdentityInfo is UserIdentityInfoX509 {
  return (userIdentityInfo as Partial<UserIdentityInfoX509>).certificateData !== undefined;
}

/**
 * the credentials each session was last activated with: `null` for anonymous, no entry while
 * the session has never been activated.
 *
 * Kept outside the session object, so that the session does not expose them (logging,
 * JSON.stringify, debugger). They are needed to re-activate or re-create the session after a
 * connection loss, see documentation/adr/0002-server-ended-sessions-are-restored.md
 */
const sessionCredentials = new WeakMap<ClientSession, UserIdentityInfo | null>();

/** @internal the credentials the session was last activated with, see {@link sessionCredentials} */
export function getSessionUserIdentityInfo(
  session: ClientSession
): UserIdentityInfo | null | undefined {
  return sessionCredentials.get(session);
}

/**
 * @internal remembers the credentials the session has been activated with. A copy is stored, so
 * later changes to the caller's object do not change what a re-activation replays.
 */
export function setSessionUserIdentityInfo(
  session: ClientSession,
  userIdentityInfo: UserIdentityInfo | null
): void {
  sessionCredentials.set(session, copyUserIdentityInfo(userIdentityInfo));
}

function copyUserIdentityInfo(userIdentityInfo: UserIdentityInfo | null): UserIdentityInfo | null {
  if (!userIdentityInfo) {
    return null;
  }
  const copy: Record<string, unknown> = { ...userIdentityInfo };
  for (const key of ['tokenData', 'certificateData']) {
    if (copy[key] instanceof Uint8Array) {
      copy[key] = copy[key].slice();
    }
  }
  return copy;
}

/** describes the credentials without their secrets */
export function describeUserIdentity(userIdentityInfo: UserIdentityInfo | null): UserIdentity {
  if (userIdentityInfo && isUserNamePassword(userIdentityInfo)) {
    return { type: 'userName', userName: userIdentityInfo.userName };
  }
  if (userIdentityInfo && isIssued(userIdentityInfo)) {
    return { type: 'issued' };
  }
  return { type: 'anonymous' };
}
