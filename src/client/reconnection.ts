/* eslint-disable max-len */
import { ClientSession } from './client_session';
import { debugLog, doDebug } from '../common/debug';
import { ErrorCallback } from './client_base';
import { OPCUAClient } from './opcua_client';
import { map as async_map, series as async_series } from 'async';
import { StatusCodes } from '../constants';
import { StatusCode } from '../basic-types/status_code';
import { assert } from '../assert';
import { TransferSubscriptionsRequest } from '../service-subscription';

/**
 * true when a session must not be repaired (any further): it has been closed, or it has been
 * detached from its client
 */
function isGone(session: ClientSession): boolean {
  return session.closed || !session.client;
}

//
// a new secure channel has be created, we need to reactivate the corresponding session,
// and reestablish the subscription and restart the publish engine.
//
//
// see OPC UA part 4 ( version 1.03 ) figure 34 page 106
// 6.5 Reestablishing subscription....
//
//
//
//                      +---------------------+
//                      | CreateSecureChannel |
//                      | CreateSession       |
//                      | ActivateSession     |
//                      +---------------------+
//                                |
//                                |
//                                v
//                      +---------------------+
//                      | CreateSubscription  |<-------------------------------------------------------------+
//                      +---------------------+                                                              |
//                                |                                                                         (1)
//                                |
//                                v
//                      +---------------------+
//     (2)------------->| StartPublishEngine  |
//                      +---------------------+
//                                |
//                                V
//                      +---------------------+
//             +------->| Monitor Connection  |
//             |        +---------------------+
//             |                    |
//             |                    v
//             |          Good    /   \
//             +-----------------/ SR? \______Broken_____+
//                               \     /                 |
//                                \   /                  |
//                                                       |
//                                                       v
//                                                 +---------------------+
//                                                 |                     |
//                                                 | CreateSecureChannel |<-----+
//                                                 |                     |      |
//                                                 +---------------------+      |
//                                                         |                    |
//                                                         v                    |
//                                                       /   \                  |
//                                                      / SR? \______Bad________+
//                                                      \     /
//                                                       \   /
//                                                         |
//                                                         |Good
//                                                         v
//                                                 +---------------------+
//                                                 |                     |
//                                                 | ActivateSession     |
//                                                 |                     |
//                                                 +---------------------+
//                                                         |
//                                                         v                    +-------------------+       +----------------------+
//                                                       /   \                  | CreateSession     |       |                      |
//                                                      / SR? \______Bad_______>| ActivateSession   |-----> | TransferSubscription |
//                                                      \     /                 |                   |       |                      |       (1)
//                                                       \   /                  +-------------------+       +----------------------+        ^
//                                                         | Good                                                      |                    |
//                                                         v   (for each subscription)                                   |                    |
//                                                 +--------------------+                                            /   \                  |
//                                                 |                    |                                     OK    / OK? \______Bad________+
//                                                 | RePublish          |<----------------------------------------- \     /
//                                             +-->|                    |                                            \   /
//                                             |   +--------------------+
//                                             |           |
//                                             |           v
//                                             | GOOD    /   \
//                                             +------  / SR? \______Bad SubscriptionInvalidId______>(1)
// (2)                                                  \     /
//  ^                                                    \   /
//  |                                                      |
//  |                                                      |
//  |                             BadMessageNotAvailable   |
//  +------------------------------------------------------+

function _ask_for_subscription_republish(session: ClientSession, callback: ErrorCallback) {
  if (isGone(session)) {
    debugLog('_ask_for_subscription_republish :  session is closed');
    return callback(new Error('askForSubscriptionRepublish => canceled because session is closed'));
  }

  debugLog('_ask_for_subscription_republish ');
  // xx assert(session.getPublishEngine().nbPendingPublishRequests === 0, "at this time, publish request queue shall still be empty");
  session.getPublishEngine().republish((err) => {
    if (isGone(session)) {
      return callback(
        new Error('Cannot complete subscription republish due to session termination')
      );
    }

    debugLog('_ask_for_subscription_republish done' + (err ? err.message : 'OKs'));
    // xx assert(session.getPublishEngine().nbPendingPublishRequests === 0);
    session.resumePublishEngine();
    callback(err);
  });
}

function repair_client_session_by_recreating_a_new_session(
  client: OPCUAClient,
  session: ClientSession,
  cb: ErrorCallback
) {
  if (doDebug) {
    debugLog(
      ' repairing client session by_recreating a new session ',
      session.sessionId.toString()
    );
  }

  if (isGone(session)) {
    debugLog('Aborting reactivation of old session because user requested session to be closed');
    return cb(new Error('reconnection cancelled due to session termination'));
  }

  let new_session: ClientSession;
  // const listenerCountBefore = session.listenerCount();

  async_series(
    [
      function suspend_old_session_publish_engine(callback: ErrorCallback) {
        if (isGone(session)) {
          return callback(
            new Error('Cannot complete subscription republish due to session termination')
          );
        }
        debugLog('    => suspend old session publish engine....');
        session.getPublishEngine().suspend(true);
        callback();
      },
      function create_new_session(callback: ErrorCallback) {
        if (isGone(session)) {
          return callback(
            new Error('Cannot complete subscription republish due to session termination')
          );
        }

        debugLog('    => creating a new session ....');
        // create new session, based on old session,
        // so we can reuse subscriptions data
        (<any>client).__createSession_step2(
          session,
          function (err: Error, _new_session: ClientSession) {
            debugLog('    => creating a new session (based on old session data).... Done');
            if (!err) {
              new_session = _new_session;
              assert(session === _new_session, 'session should have been recycled');
            }
            callback(err);
          }
        );
      },
      function activate_new_session(callback: ErrorCallback) {
        if (isGone(session)) {
          return callback(
            new Error('Cannot complete subscription republish due to session termination')
          );
        }
        debugLog('    => activating a new session ....');

        // options = null: replay the identity the session was activated with,
        // see OPCUAClient#_activateSession
        (<any>client)._activateSession(new_session, null, function (err: Error) {
          debugLog('    =>  activating a new session .... Done');
          /// xx self._addSession(new_session);
          callback(err);
        });
      },
      function attempt_subscription_transfer(callback: ErrorCallback) {
        if (isGone(session)) {
          return callback(
            new Error('Cannot complete subscription republish due to session termination')
          );
        }
        // get the old subscriptions id from the old session
        const subscriptionsIds = session.getPublishEngine().getSubscriptionIds();

        debugLog(
          '  session subscriptionCount = ',
          new_session.getPublishEngine().subscriptionCount
        );
        if (subscriptionsIds.length === 0) {
          debugLog(' No subscriptions => skipping transfer subscriptions');
          return callback(); // no need to transfer subscriptions
        }
        debugLog(
          '    => asking server to transfer subscriptions = [',
          subscriptionsIds.join(', '),
          ']'
        );
        // Transfer subscriptions
        const subscriptionsToTransfer = {
          subscriptionIds: subscriptionsIds,
          sendInitialValues: false,
        };

        // assert(new_session.getPublishEngine().nbPendingPublishRequests === 0, 'we should not be publishing here');
        new_session.transferSubscriptions(
          new TransferSubscriptionsRequest(subscriptionsToTransfer),
          (err, transferSubscriptionsResponse) => {
            if (err) {
              // when transfer subscription has failed, we have no other choice but
              // recreate the subscriptions on the server side
              return callback(err);
            }

            if (!transferSubscriptionsResponse) {
              throw new Error('internal error');
            }

            const results = transferSubscriptionsResponse.results;

            // istanbul ignore next
            if (doDebug) {
              debugLog(
                '    =>  transfer subscriptions  done',
                results.map((x) => x.statusCode?.toString()).join(' ')
              );
            }

            const subscriptions_to_recreate = [];

            // some subscriptions may be marked as invalid on the server side ...
            // those one need to be recreated and repaired ....
            for (let i = 0; i < results.length; i++) {
              const statusCode = results[i].statusCode;
              if (statusCode === StatusCodes.BadSubscriptionIdInvalid) {
                // repair subscription
                debugLog(
                  '         WARNING SUBSCRIPTION  ' + subscriptionsIds[i] + ' SHOULD BE RECREATED'
                );
                subscriptions_to_recreate.push(subscriptionsIds[i]);
              } else {
                const availableSequenceNumbers = results[i].availableSequenceNumbers;
                debugLog(
                  '         SUBSCRIPTION ' +
                    subscriptionsIds[i] +
                    ' CAN BE REPAIRED AND AVAILABLE ' +
                    availableSequenceNumbers
                );
                // should be Good.
              }
            }
            debugLog(
              '  new session subscriptionCount = ',
              new_session.getPublishEngine().subscriptionCount
            );

            async_map(
              subscriptions_to_recreate,
              function recreate_subscription(subscriptionId: number, next: () => void) {
                if (!session.getPublishEngine().hasSubscription(subscriptionId)) {
                  debugLog('          => CANNOT RECREATE SUBSCRIPTION  ', subscriptionId);
                  return next();
                }
                const subscription = session.getPublishEngine().getSubscription(subscriptionId);
                assert(subscription.constructor.name === 'ClientSubscription');
                debugLog('          => RECREATING SUBSCRIPTION  ', subscriptionId);
                assert(subscription.session === new_session, 'must have the session');

                subscription.recreateSubscriptionAndMonitoredItem(function (error) {
                  if (error) {
                    console.log('_recreateSubscription failed !');
                  }
                  debugLog(
                    '          => RECREATING SUBSCRIPTION  AND MONITORED ITEM DONE ',
                    subscriptionId
                  );
                  next();
                });
              },
              callback
            );
          }
        );
      },
      function ask_for_subscription_republish(callback: ErrorCallback) {
        if (isGone(session)) {
          return callback(
            new Error('Cannot complete subscription republish due to session termination')
          );
        }
        // assert(new_session.getPublishEngine().nbPendingPublishRequests === 0, 'we should not be publishing here');
        //      call Republish
        return _ask_for_subscription_republish(new_session, callback);
      },
      function start_publishing_as_normal(callback: ErrorCallback) {
        if (isGone(session)) {
          return callback(
            new Error('Cannot complete subscription republish due to session termination')
          );
        }
        new_session.getPublishEngine().suspend(false);
        // const listenerCountAfter = session.listenerCount();
        assert(new_session === session);
        // debugLog('listenerCountBefore =', listenerCountBefore, 'listenerCountAfter = ', listenerCountAfter );
        //  assert(listenerCountAfter >0 && listenerCountAfter === listenerCountBefore);
        callback();
      },
    ],
    cb
  );
}

/** the callbacks waiting for the repair that is running for a session */
const repairsInProgress = new WeakMap<ClientSession, ErrorCallback[]>();

/**
 * the status a session is closed with when it cannot be restored: the service result the server
 * answered with, if any
 */
function statusOfFailedRepair(err: Error): StatusCode {
  const serviceResult = (err as { response?: { responseHeader?: { serviceResult?: unknown } } })
    .response?.responseHeader?.serviceResult;
  return serviceResult instanceof StatusCode ? serviceResult : StatusCodes.BadSessionIdInvalid;
}

/**
 * restores a session, after the secure channel has been re-established or after the server has
 * ended the session (OPC UA Part 4 §6.7): ActivateSession, or else a new session that takes over
 * the subscriptions. Emits `session_restored` on success.
 *
 * - only one repair runs per session: a repair requested while another one is running for the
 *   same session waits for that one
 * - when the repair fails while the connection is up, the session cannot be restored and is
 *   closed (only this session; the client stays connected)
 * - when it fails because the connection is gone, the session is left for the reconnection
 *
 * See documentation/adr/0002-server-ended-sessions-are-restored.md
 */
export function repair_client_session(
  client: OPCUAClient,
  session: ClientSession,
  callback: ErrorCallback
) {
  const waiting = repairsInProgress.get(session);
  if (waiting) {
    waiting.push(callback);
    return;
  }
  const callbacks = [callback];
  repairsInProgress.set(session, callbacks);

  _repair_client_session(client, session, (err?: Error | null) => {
    repairsInProgress.delete(session);
    if (!err && !isGone(session)) {
      if (doDebug) {
        debugLog('session has been restored', session.sessionId?.toString());
      }
      // a throwing listener cannot keep the reconnection from completing: ClientSession is a
      // SafeEventEmitter, which reports listener errors asynchronously
      session.emit('session_restored');
    } else if (err && !isGone(session) && session.isChannelValid()) {
      debugLog('session cannot be restored, closing it: ' + err.message);
      (<any>client)._removeSession(session);
      session._closeLocally(statusOfFailedRepair(err));
    }
    for (const cb of callbacks) {
      cb(err);
    }
  });
}

function _repair_client_session(
  client: OPCUAClient,
  session: ClientSession,
  callback: ErrorCallback
) {
  if (doDebug) {
    debugLog('TRYING TO REACTIVATE EXISTING SESSION ', session.sessionId.toString());
    debugLog('  SubscriptionIds :', session.getPublishEngine().getSubscriptionIds());
  }
  // options = null: replay the identity the session was activated with,
  // see OPCUAClient#_activateSession
  (<any>client)._activateSession(session, null, function (err: Error) {
    //
    // Note: current limitation :
    //  - The reconnection doesn't work yet, if connection break is caused by a server that crashes and restarts.
    //
    debugLog('ActivateSession : ', err ? err.message : ' SUCCESS !!! ');
    if (err) {
      //  activate old session has failed => let's  recreate a new Channel and transfer the subscription
      return repair_client_session_by_recreating_a_new_session(client, session, callback);
    } else {
      // activate old session has succeeded => let's call Republish
      return _ask_for_subscription_republish(session, callback);
    }
  });
}

export function repair_client_sessions(client: OPCUAClient, callback: ErrorCallback) {
  debugLog(' Starting sessions reactivation');
  // repair session
  // a copy: a session that cannot be restored is removed from the client during the repair
  const sessions = [...client.sessions];
  async_map(
    sessions,
    function (session: ClientSession, next: ErrorCallback) {
      // a session that cannot be restored is closed on its own, see repair_client_session:
      // it does not take the other sessions or the client down
      repair_client_session(client, session, () => next());
    },
    function (err) {
      return callback(err);
    }
  );
}
