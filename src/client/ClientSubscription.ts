'use strict';
/**
 * @module opcua.client
 */

import { SafeEventEmitter } from '../eventemitter';
import { StatusCodes } from '../constants';
import { assert } from '../assert';

import { TimestampsToReturn } from '../generated/TimestampsToReturn';
import { AttributeIds } from '../constants';
import { resolveNodeId } from '../nodeid/nodeid';

import * as subscription_service from '../service-subscription';

import { ClientSession } from './client_session';
import { MonitoredItem } from './MonitoredItem';
import { ReadValueId, IReadValueId } from '../generated/ReadValueId';

import { MonitoredItemGroup } from './MonitoredItemGroup';

import { doDebug, debugLog } from '../common/debug';
import { ClientSidePublishEngine } from './client_publish_engine';

import { series } from 'async';
import { IMonitoringParameters } from '../generated/MonitoringParameters';

import { ICreateSubscriptionRequest } from '../generated/CreateSubscriptionRequest';
import { MonitoredItemBase } from './MonitoredItemBase';
import { ErrorCallback } from './client_base';
import { RequestHeader } from '../generated/RequestHeader';
import { StatusCode } from '../basic-types';
import { DiagnosticInfo } from '../data-model';

interface ClientSubscriptionEvents {
  started: (subscription_id: number) => void;
  /** the CreateSubscription request failed; the subscription is unusable (state `'failed'`) */
  create_failed: (err: Error) => void;
  terminated: () => void;
  item_added: (mi: MonitoredItemBase) => void;
  keepalive: () => void;
  internal_error: (err: Error) => void;
  raw_notification: (nm: subscription_service.NotificationMessage) => void;
  received_notifications: (nm: subscription_service.NotificationMessage) => void;
  status_changed: (status: StatusCode, diagnosticInfo: DiagnosticInfo) => void;
}

/**
 * the lifecycle state of a {@link ClientSubscription}
 *
 * - `'pending'`: the CreateSubscription request has not been answered yet
 * - `'active'`: the subscription exists on the server
 * - `'failed'`: the CreateSubscription request failed, the subscription is unusable
 * - `'terminated'`: the subscription has been terminated
 */
export type ClientSubscriptionState = 'pending' | 'active' | 'failed' | 'terminated';

/**
 * a object to manage a subscription on the client side.
 *
 * @class ClientSubscription
 * @extends SafeEventEmitter
 *
 * @param session
 * @param options {Object}
 * @param options.requestedPublishingInterval {Number}
 * @param options.requestedLifetimeCount {Number}
 * @param options.requestedMaxKeepAliveCount {Number}
 * @param options.maxNotificationsPerPublish {Number}
 * @param options.publishingEnabled {Boolean}
 * @param options.priority {Number}
 * @constructor
 *
 * events:
 *    "started",     callback(subscriptionId)  : the subscription has been initiated
 *    "create_failed", callback(err)           : the subscription could not be created on the server
 *    "terminated"                             : the subscription has been deleted
 *    "internal_error", callback(err)          : the subscription has received an error
 *    "keepalive",                             : the subscription has received a keep alive message from the server
 *    "received_notifications",                : the subscription has received one or more notification
 */
export class ClientSubscription extends SafeEventEmitter<ClientSubscriptionEvents> {
  protected hasTimedOut = false;

  protected _publishEngine: ClientSidePublishEngine;
  protected _state: ClientSubscriptionState;
  private _terminatedEventEmitted = false;
  /** the server-assigned id; set once the subscription has been created on the server */
  protected _subscriptionId?: number;
  /** the error of a failed CreateSubscription request (state `'failed'`) */
  protected _createError?: Error;
  protected _publishingEnabled: boolean;
  protected _publishingInterval: number;
  protected lifetimeCount: number;
  protected maxKeepAliveCount: number;
  protected maxNotificationsPerPublish: number;
  protected priority: number;

  protected _next_client_handle: number;
  protected monitoredItems: { [key: number]: MonitoredItemBase };

  protected _timeoutHint = 0;
  protected _lastSequenceNumber: number;
  protected lastRequestSentTime: number;

  /**
   * the associated session
   * @property session
   * @type {ClientSession}
   */
  public get session() {
    assert(this._publishEngine.session, 'expecting a valid session here');
    return this._publishEngine.session;
  }

  /**
   * the server-assigned subscription id.
   *
   * `undefined` until the subscription has been created on the server (and if its creation
   * failed). It does not change when the subscription is terminated; use {@link state} for that.
   */
  public get subscriptionId(): number | undefined {
    return this._subscriptionId;
  }

  /** the lifecycle state of the subscription */
  public get state(): ClientSubscriptionState {
    return this._state;
  }

  public get timeoutHint() {
    return this._timeoutHint;
  }

  public get lastSequenceNumber() {
    return this._lastSequenceNumber;
  }

  constructor(session: ClientSession, options: ICreateSubscriptionRequest) {
    super();

    this._publishEngine = session.getPublishEngine();

    /// / options should have
    // var allowedProperties = [
    //    'requestedPublishingInterval',
    //    'requestedLifetimeCount',
    //    'requestedMaxKeepAliveCount',
    //    'maxNotificationsPerPublish',
    //    'publishingEnabled',
    //    'priority'
    // ];

    options = options || {};
    options.requestedPublishingInterval = options.requestedPublishingInterval || 100;
    options.requestedLifetimeCount = options.requestedLifetimeCount || 60;
    options.requestedMaxKeepAliveCount = options.requestedMaxKeepAliveCount || 10;
    options.maxNotificationsPerPublish =
      options.maxNotificationsPerPublish === null ||
      options.maxNotificationsPerPublish === undefined
        ? 0
        : options.maxNotificationsPerPublish;
    options.publishingEnabled = options.publishingEnabled ? true : false;
    options.priority = options.priority || 1;

    this._publishingInterval = options.requestedPublishingInterval;
    this.lifetimeCount = options.requestedLifetimeCount;
    this.maxKeepAliveCount = options.requestedMaxKeepAliveCount;
    this.maxNotificationsPerPublish = options.maxNotificationsPerPublish;
    this._publishingEnabled = options.publishingEnabled;
    this.priority = options.priority;

    this._state = 'pending';
    this._lastSequenceNumber = -1;

    this._next_client_handle = 0;
    this.monitoredItems = {};

    this.lastRequestSentTime = 0;

    /**
     * set to True when the server has notified us that this sbuscription has timed out
     * ( maxLifeCounter x published interval without being able to process a PublishRequest
     * @property hasTimedOut
     * @type {boolean}
     */
    this.hasTimedOut = false;

    window.setImmediate(() => {
      this.__create_subscription((err) => {
        if (err) {
          if (this._state !== 'pending') {
            // terminated while the request was in flight: 'terminated' has already been emitted
            return;
          }
          this._state = 'failed';
          this._createError = err;
          window.setImmediate(() => {
            /**
             * notify the observers that the subscription could not be created
             * @event create_failed
             * @param {Error} err the error
             */
            this.emit('create_failed', err);
          });
          return;
        }
        window.setImmediate(() => {
          /**
           * notify the observers that the subscription has now started
           * @event started
           */
          this.emit('started', <number>this.subscriptionId);
        });
      });
    });
  }

  /**
   * Creates a subscription and calls back once it has been created on the server.
   *
   * @param session the session to create the subscription on
   * @param options the subscription parameters
   * @param callback called with the started subscription, or with the error if the creation failed
   */
  public static create(
    session: ClientSession,
    options: ICreateSubscriptionRequest,
    callback: (err: Error | null, subscription?: ClientSubscription) => void
  ): ClientSubscription {
    assert('function' === typeof callback);
    const subscription = new ClientSubscription(session, options);

    const cleanup = () => {
      subscription.off('started', onStarted);
      subscription.off('create_failed', onFailed);
      subscription.off('terminated', onTerminated);
    };
    const onStarted = () => {
      cleanup();
      callback(null, subscription);
    };
    const onFailed = (err: Error) => {
      cleanup();
      callback(err);
    };
    const onTerminated = () => {
      cleanup();
      callback(new Error('subscription has been terminated before it was created'));
    };

    subscription.on('started', onStarted);
    subscription.on('create_failed', onFailed);
    subscription.on('terminated', onTerminated);
    return subscription;
  }

  /**
   * Creates a subscription and resolves once it has been created on the server.
   *
   * @param session the session to create the subscription on
   * @param options the subscription parameters
   * @returns the started subscription; rejects if the creation failed
   */
  public static createP(
    session: ClientSession,
    options: ICreateSubscriptionRequest
  ): Promise<ClientSubscription> {
    return new Promise((res, rej) => {
      ClientSubscription.create(session, options, (err, subscription) => {
        if (err || !subscription) {
          rej(err);
        } else {
          res(subscription);
        }
      });
    });
  }

  protected __create_subscription(callback: ErrorCallback) {
    assert('function' === typeof callback);

    const session = this._publishEngine.session;
    if (!session) {
      // the session has been closed before the deferred request could be sent
      return callback(new Error('the session has been closed'));
    }

    debugLog('ClientSubscription created ');

    const request = new subscription_service.CreateSubscriptionRequest({
      requestedPublishingInterval: this._publishingInterval,
      requestedLifetimeCount: this.lifetimeCount,
      requestedMaxKeepAliveCount: this.maxKeepAliveCount,
      maxNotificationsPerPublish: this.maxNotificationsPerPublish,
      publishingEnabled: this._publishingEnabled,
      priority: this.priority,
    });

    session.createSubscription(request, (err, response) => {
      if (err) {
        /* istanbul ignore next */
        this.emit('internal_error', err);
        if (callback) {
          return callback(err);
        }
      } else {
        if (this._state === 'terminated') {
          // terminated while the request was in flight: the server has created a subscription
          // nobody is going to use, so delete it again instead of bringing this one back to life
          session.deleteSubscriptions({ subscriptionIds: [response.subscriptionId] }, () => {});
          return callback(new Error('subscription has been terminated before it was created'));
        }
        this._subscriptionId = response.subscriptionId;
        this._state = 'active';
        this._publishingInterval = response.revisedPublishingInterval;
        this.lifetimeCount = response.revisedLifetimeCount;
        this.maxKeepAliveCount = response.revisedMaxKeepAliveCount;

        this._timeoutHint = (this.maxKeepAliveCount + 10) * this._publishingInterval;

        if (doDebug) {
          debugLog('registering callback');
          debugLog('publishingInterval               ' + this._publishingInterval);
          debugLog('lifetimeCount                    ' + this.lifetimeCount);
          debugLog('maxKeepAliveCount                ' + this.maxKeepAliveCount);
          debugLog('publish request timeout hint =   ' + this._timeoutHint);
          debugLog('hasTimedOut                      ' + this.hasTimedOut);
        }

        this._publishEngine.registerSubscription(this);

        if (callback) {
          callback(err);
        }
      }
    });
  }

  protected __on_publish_response_DataChangeNotification(
    notification: subscription_service.DataChangeNotification
  ) {
    assert(notification instanceof subscription_service.DataChangeNotification);

    const monitoredItems = notification.monitoredItems;

    for (let i = 0; i < monitoredItems.length; i++) {
      const monitoredItem = monitoredItems[i];
      const monitorItemObj = this.monitoredItems[monitoredItem.clientHandle];
      if (monitorItemObj) {
        if (monitorItemObj.itemToMonitor.attributeId === AttributeIds.EventNotifier) {
          console.log(
            'Warning: Server send a DataChangeNotification for an EventNotifier. EventNotificationList was expected'
          );
          console.log(
            '         the Server may not be fully OPCUA compliant. This notification will be ignored.'
          );
        } else {
          monitorItemObj._notify_value_change(monitoredItem.value);
        }
      }
    }
  }

  protected __on_publish_response_StatusChangeNotification(
    notification: subscription_service.StatusChangeNotification
  ) {
    assert(notification instanceof subscription_service.StatusChangeNotification);

    debugLog('Client has received a Status Change Notification ' + notification.status.toString());

    // TODO !!!! what is this supposed to do --> this notification has no subscriptionId !!!!
    this._publishEngine.cleanup_acknowledgment_for_subscription((<any>notification).subscriptionId);

    if (notification.status === StatusCodes.GoodSubscriptionTransferred) {
      // OPCUA UA Spec 1.0.3 : part 3 - page 82 - 5.13.7 TransferSubscriptions:
      // If the Server transfers the Subscription to the new Session, the Server shall issue a StatusChangeNotification
      // notificationMessage with the status code Good_SubscriptionTransferred to the old Session.
      console.log(
        'ClientSubscription#__on_publish_response_StatusChangeNotification : GoodSubscriptionTransferred'
      );
      this.hasTimedOut = true;
      this.terminate(() => {});
    }
    if (notification.status === StatusCodes.BadTimeout) {
      // the server tells use that the subscription has timed out ..
      // this mean that this subscription has been closed on the server side and cannot process any
      // new PublishRequest.
      //
      // from Spec OPCUA Version 1.03 Part 4 - 5.13.1.1 Description : Page 69:
      //
      // h. Subscriptions have a lifetime counter that counts the number of consecutive publishing cycles in
      //    which there have been no Publish requests available to send a Publish response for the
      //    Subscription. Any Service call that uses the SubscriptionId or the processing of a Publish
      //    response resets the lifetime counter of this Subscription. When this counter reaches the value
      //    calculated for the lifetime of a Subscription based on the MaxKeepAliveCount parameter in the
      //    CreateSubscription Service (5.13.2), the Subscription is closed. Closing the Subscription causes
      //    its MonitoredItems to be deleted. In addition the Server shall issue a StatusChangeNotification
      //    notificationMessage with the status code Bad_Timeout.
      //
      this.hasTimedOut = true;
      this.terminate(() => {});
    }
    /**
     * notify the observers that the server has send a status changed notification (such as BadTimeout )
     * @event status_changed
     */
    this.emit('status_changed', notification.status, notification.diagnosticInfo);
  }

  protected __on_publish_response_EventNotificationList(
    notification: subscription_service.EventNotificationList
  ) {
    assert(notification instanceof subscription_service.EventNotificationList);
    const events = notification.events || [];
    for (const event of events) {
      const monitorItemObj = this.monitoredItems[event.clientHandle];
      // the item may have been deleted while this notification was in flight
      if (monitorItemObj) {
        monitorItemObj._notify_event(event.eventFields || []);
      }
    }
  }

  public onNotificationMessage(notificationMessage: subscription_service.NotificationMessage) {
    this.lastRequestSentTime = Date.now();
    assert(notificationMessage.hasOwnProperty('sequenceNumber'));

    this._lastSequenceNumber = notificationMessage.sequenceNumber;

    this.emit('raw_notification', notificationMessage);

    const notificationData = notificationMessage.notificationData;

    if (notificationData.length === 0) {
      // this is a keep alive message
      debugLog('Client : received a keep alive notification from client');
      /**
       * notify the observers that a keep alive Publish Response has been received from the server.
       * @event keepalive
       */
      this.emit('keepalive');
    } else {
      /**
       * notify the observers that some notifications has been received from the server in  a PublishResponse
       * each modified monitored Item
       * @event  received_notifications
       */
      this.emit('received_notifications', notificationMessage);
      // let publish a global event

      // now process all notifications
      for (let i = 0; i < notificationData.length; i++) {
        const notification = notificationData[i];
        if (!notification) {
          continue;
        }
        // DataChangeNotification / StatusChangeNotification / EventNotification
        switch (notification.constructor) {
          case subscription_service.DataChangeNotification:
            // now inform each individual monitored item
            this.__on_publish_response_DataChangeNotification(
              <subscription_service.DataChangeNotification>notification
            );
            break;
          case subscription_service.StatusChangeNotification:
            this.__on_publish_response_StatusChangeNotification(
              <subscription_service.StatusChangeNotification>notification
            );
            break;
          case subscription_service.EventNotificationList:
            this.__on_publish_response_EventNotificationList(
              <subscription_service.EventNotificationList>notification
            );
            break;
          default:
            console.log(' Invalid notification :', notification);
        }
      }
    }
  }

  protected _terminate_step2(callback: ErrorCallback) {
    window.setImmediate(() => {
      this._markTerminated();
      callback();
    });
  }

  /**
   * moves the subscription to the 'terminated' state and emits 'terminated', once
   */
  protected _markTerminated() {
    this._state = 'terminated';
    if (!this._terminatedEventEmitted) {
      this._terminatedEventEmitted = true;
      /**
       * notify the observers tha the client subscription has terminated
       * @event  terminated
       */
      this.emit('terminated');
    }
  }

  /**
   * @internal
   * ends the subscription on the client side only, because its session has been closed:
   * no request is sent to the server
   */
  public _terminateLocally() {
    this._markTerminated();
  }

  /**
   * @method terminate
   * @param callback
   *
   */
  public terminate(callback: ErrorCallback) {
    assert('function' === typeof callback, 'expecting a callback function');

    if (this._state === 'terminated') {
      // already terminated... just ignore
      return callback(new Error('Already Terminated'));
    }

    if (this._state === 'active') {
      this._publishEngine.unregisterSubscription(<number>this._subscriptionId);

      if (!this.session) {
        return this._terminate_step2(callback);
      }

      this.session.deleteSubscriptions(
        {
          subscriptionIds: [<number>this._subscriptionId],
        },
        (err) => {
          if (err) {
            /**
             * notify the observers that an error has occurred
             * @event internal_error
             * @param {Error} err the error
             */
            this.emit('internal_error', err);
          }
          this._terminate_step2(callback);
        }
      );
    } else {
      assert(this._state === 'pending' || this._state === 'failed');
      // mark it right away: a CreateSubscription response that arrives before the deferred
      // 'terminated' event must not bring the subscription back to life
      this._state = 'terminated';
      this._terminate_step2(callback);
    }
  }
  public terminateP(): Promise<void> {
    return new Promise((res, rej) => {
      this.terminate((err) => {
        if (err) {
          rej(err);
        } else {
          res();
        }
      });
    });
  }

  /**
   * increment and get next client handle
   * @method nextClientHandle
   */
  public nextClientHandle(): number {
    this._next_client_handle += 1;
    return this._next_client_handle;
  }

  public _add_monitored_item(clientHandle: number, monitoredItem: MonitoredItemBase) {
    assert(this.isActive(), 'subscription must be active and not terminated');
    assert(monitoredItem.monitoringParameters.clientHandle === clientHandle);
    this.monitoredItems[clientHandle] = monitoredItem;

    /**
     * notify the observers that a new monitored item has been added to the subscription.
     * @event item_added
     * @param {MonitoredItem} the monitored item.
     */
    this.emit('item_added', monitoredItem);
  }

  protected _wait_for_subscription_to_be_ready(done: ErrorCallback) {
    const self = this;

    function wait_for_subscription_and_monitor() {
      if (self._state === 'pending') {
        // the subscriptionID is not yet known because the server hasn't replied yet
        // let postpone this call, a little bit, to let things happen
        window.setImmediate(wait_for_subscription_and_monitor);
      } else if (self._state === 'failed') {
        // the subscription could not be created, it will never become ready
        done(
          new Error(
            'subscription could not be created: ' + (self._createError?.message ?? 'unknown error'),
            { cause: self._createError }
          )
        );
      } else if (self._state === 'terminated') {
        // the subscription has been terminated in the meantime
        // this indicates a potential issue in the code using this api.
        if ('function' === typeof done) {
          done(new Error('subscription has been deleted'));
        }
      } else {
        done();
      }
    }

    window.setImmediate(wait_for_subscription_and_monitor);
  }
  /**
 * add a monitor item to the subscription
 * waits for the subscription to be ready
 *
 * @method monitor
 * @async
 * @param itemToMonitor                        {ReadValueId}
 * @param itemToMonitor.nodeId                 {NodeId}
 * @param itemToMonitor.attributeId            {AttributeId}
 * @param itemToMonitor.indexRange             {null|NumericRange}
 * @param itemToMonitor.dataEncoding
 * @param requestedParameters                  {MonitoringParameters}
 * @param requestedParameters.clientHandle     {IntegerId}
 * @param requestedParameters.samplingInterval {Duration}
 * @param requestedParameters.filter           {ExtensionObject|null} EventFilter/DataChangeFilter
 * @param requestedParameters.queueSize        {Counter}
 * @param requestedParameters.discardOldest    {Boolean}
 * @param timestampsToReturn                   {TimestampsToReturn} // {TimestampsToReturnId}
 * @param  [done]                              {(err: Error|null, mItem?: MonitoredItem) => void} optional done callback
 * @return {ClientMonitoredItem}
 *
 *
 * Monitoring a simple Value Change
 * ---------------------------------
 *
 * @example:
 *
 *   clientSubscription.monitor(
 *     // itemToMonitor:
 *     {
 *       nodeId: "ns=0;i=2258",
 *       attributeId: AttributeIds.Value,
 *       indexRange: null,
 *       dataEncoding: { namespaceIndex: 0, name: null }
 *     },
 *     // requestedParameters:
 *     {
 *        samplingInterval: 3000,
 *        filter: null,
 *        queueSize: 1,
 *        discardOldest: true
 *     },
 *     TimestampsToReturn.Neither
 *   );
 *
 * Monitoring a Value Change With a DataChange  Filter
 * ---------------------------------------------------
 *
 * options.trigger       {DataChangeTrigger} {Status|StatusValue|StatusValueTimestamp}
 * options.deadbandType  {DeadbandType}      {None|Absolute|Percent}
 * options.deadbandValue {Double}

 * @example:
 *
 *   clientSubscription.monitor(
 *     // itemToMonitor:
 *     {
 *       nodeId: "ns=0;i=2258",
 *       attributeId: AttributeIds.Value,
 *     },
 *     // requestedParameters:
 *     {
 *        samplingInterval: 3000,
 *        filter: new DataChangeFilter({
 *             trigger: DataChangeTrigger.StatusValue,
 *             deadbandType: DeadBandType.Absolute,
 *             deadbandValue: 0.1
 *        }),
 *        queueSize: 1,
 *        discardOldest: true
 *     },
 *     TimestampsToReturn.Neither
 *   );
 *
 *
 * Monitoring an Event
 * -------------------
 *
 *  If the monitor attributeId is EventNotifier then the filter must be specified
 *
 * @example:
 *
 *  var filter =  new subscription_service.EventFilter({
 *    selectClauses: [
 *             { browsePath: [ {name: 'ActiveState'  }, {name: 'id'}  ]},
 *             { browsePath: [ {name: 'ConditionName'}                ]}
 *    ],
 *    whereClause: []
 *  });
 *
 *  clientSubscription.monitor(
 *     // itemToMonitor:
 *     {
 *       nodeId: "ns=0;i=2258",
 *       attributeId: AttributeIds.EventNotifier,
 *       indexRange: null,
 *       dataEncoding: { namespaceIndex: 0, name: null }
 *     },
 *     // requestedParameters:
 *     {
 *        samplingInterval: 3000,
 *
 *        filter: filter,
 *
 *        queueSize: 1,
 *        discardOldest: true
 *     },
 *     TimestampsToReturn.Neither
 *   );
 *
 *
 *
 *
 *
 *
 */
  public monitor(
    itemToMonitor: ReadValueId,
    requestedParameters: IMonitoringParameters,
    timestampsToReturn: TimestampsToReturn,
    done?: (err: Error | null, mItem?: MonitoredItem) => void
  ) {
    assert(done === undefined || 'function' === typeof done);

    itemToMonitor.nodeId = resolveNodeId(itemToMonitor.nodeId);
    const monitoredItem = new MonitoredItem(
      this,
      itemToMonitor,
      requestedParameters,
      timestampsToReturn
    );

    this._wait_for_subscription_to_be_ready((err) => {
      if (err) {
        return done && done(err);
      }
      monitoredItem._monitor(function (error?: Error | null) {
        if (error) {
          return done && done(error);
        }
        if (done) {
          done(error ?? null, monitoredItem);
        }
      });
    });
    return monitoredItem;
  }
  public monitorP(
    itemToMonitor: ReadValueId,
    requestedParameters: IMonitoringParameters,
    timestampsToReturn: TimestampsToReturn
  ): Promise<MonitoredItem> {
    return new Promise((res, rej) => {
      this.monitor(itemToMonitor, requestedParameters, timestampsToReturn, (err, monitoredItem) => {
        if (err || !monitoredItem) {
          rej(err);
        } else {
          res(monitoredItem);
        }
      });
    });
  }

  /**
   * add monitored items to the subscription
   * waits for the subscription to be ready
   *
   * if @param requestedParameters is a single instance this parameter set is used for
   * all monitored items
   * if it is an array every itemToMonitor gets its own parameter set, that means
   * both array lengths have to be equal
   *
   * @method monitorItems
   * @param itemsToMonitor
   * @param requestedParameters
   * @param timestampsToReturn
   * @param done
   */
  public monitorItems(
    itemsToMonitor: IReadValueId[],
    requestedParameters: IMonitoringParameters | IMonitoringParameters[],
    timestampsToReturn?: TimestampsToReturn,
    done?: (err: Error | null, mItemGroup?: MonitoredItemGroup) => void
  ): MonitoredItemGroup {
    // Try to resolve the nodeId and fail fast if we can't.
    itemsToMonitor.forEach(function (itemToMonitor) {
      itemToMonitor.nodeId = resolveNodeId(itemToMonitor.nodeId);
    });

    const monitoredItemGroup = new MonitoredItemGroup(
      this,
      itemsToMonitor,
      requestedParameters,
      timestampsToReturn
    );

    this._wait_for_subscription_to_be_ready(function (err) {
      if (err) {
        return done && done(err);
      }
      monitoredItemGroup._monitor(function (error1) {
        if (error1) {
          return done && done(error1);
        }
        if (done) {
          done(error1 ?? null, monitoredItemGroup);
        }
      });
    });
    return monitoredItemGroup;
  }
  public monitorItemsP(
    itemsToMonitor: IReadValueId[],
    requestedParameters: IMonitoringParameters | IMonitoringParameters[],
    timestampsToReturn: TimestampsToReturn
  ): Promise<MonitoredItemGroup> {
    return new Promise((res, rej) => {
      this.monitorItems(
        itemsToMonitor,
        requestedParameters,
        timestampsToReturn,
        (err, monitoredItemGroup) => {
          if (err || !monitoredItemGroup) {
            rej(err);
          } else {
            res(monitoredItemGroup);
          }
        }
      );
    });
  }

  public isActive(): boolean {
    return this._state === 'active';
  }

  protected _remove(monitoredItem: MonitoredItemBase) {
    const clientHandle = monitoredItem.monitoringParameters.clientHandle;
    assert(clientHandle > 0);

    if (!this.monitoredItems.hasOwnProperty(clientHandle)) {
      return; // maybe monitoredItem failed to be created  ....
    }
    assert(clientHandle in this.monitoredItems);
    monitoredItem.removeAllListeners();
    delete this.monitoredItems[clientHandle];
  }

  /**
   * Deletes the monitored items with the given server-assigned ids: drops them client-side
   * (map entry and listeners) and deletes them on the server.
   *
   * Ids that are not monitored through this subscription are still sent to the server.
   *
   * @param monitoredItemIds the server-assigned ids of the items to delete
   * @param callback called with the server's error, if any
   * @param requestHeader optional request header (e.g. a custom `timeoutHint`)
   */
  public deleteMonitoredItems(
    monitoredItemIds: number[],
    callback: ErrorCallback,
    requestHeader?: RequestHeader
  ): void {
    assert(Array.isArray(monitoredItemIds));
    assert(this.isActive());

    if (monitoredItemIds.length > 0) {
      const ids = new Set(monitoredItemIds);
      // eslint-disable-next-line guard-for-in
      for (const key in this.monitoredItems) {
        const monitoredItem = this.monitoredItems[key];
        if (monitoredItem.monitoredItemId !== undefined && ids.has(monitoredItem.monitoredItemId)) {
          this._remove(monitoredItem);
        }
      }
    }

    this._send_delete_monitored_items(monitoredItemIds, callback, requestHeader);
  }
  public deleteMonitoredItemsP(
    monitoredItemIds: number[],
    requestHeader?: RequestHeader
  ): Promise<void> {
    return new Promise((res, rej) => {
      this.deleteMonitoredItems(
        monitoredItemIds,
        (err) => {
          if (err) {
            rej(err);
          } else {
            res();
          }
        },
        requestHeader
      );
    });
  }

  public _delete_monitored_items(
    monitoredItems: MonitoredItemBase[],
    callback: ErrorCallback
  ): void {
    assert(Array.isArray(monitoredItems));
    assert(this.isActive());

    // the items are known, no need to look them up by id
    monitoredItems.forEach((monitoredItem) => {
      this._remove(monitoredItem);
    });

    this._send_delete_monitored_items(
      monitoredItems.map((monitoredItem) => monitoredItem.monitoredItemId!),
      callback
    );
  }

  /**
   * The single place that sends DeleteMonitoredItems for this subscription. Callers must have
   * removed the items client-side already.
   */
  private _send_delete_monitored_items(
    monitoredItemIds: number[],
    callback: ErrorCallback,
    requestHeader?: RequestHeader
  ): void {
    this.session._deleteMonitoredItemsOnServer(
      {
        requestHeader,
        subscriptionId: this.subscriptionId,
        monitoredItemIds,
      },
      (err) => callback(err)
    );
  }

  protected _delete_monitored_item(
    monitoredItem: MonitoredItemBase,
    callback: ErrorCallback
  ): void {
    this._delete_monitored_items([monitoredItem], callback);
  }

  public setPublishingMode(publishingEnabled: boolean, callback: ErrorCallback): void {
    assert('function' === typeof callback);
    this.session.setPublishingMode(
      publishingEnabled,
      <number>this._subscriptionId,
      (err, results) => {
        if (err || !results) {
          return callback(err);
        }
        if (results[0] !== StatusCodes.Good) {
          return callback(new Error('Cannot setPublishingMode ' + results[0].toString()));
        }
        callback();
      }
    );
  }
  public setPublishingModeP(publishingEnabled: boolean): Promise<void> {
    return new Promise((res, rej) => {
      this.setPublishingMode(publishingEnabled, (err) => {
        if (err) {
          rej(err);
        } else {
          res();
        }
      });
    });
  }

  /**
   *  utility function to recreate new subscription
   *  @method recreateSubscriptionAndMonitoredItem
   */
  public recreateSubscriptionAndMonitoredItem(callback: ErrorCallback) {
    debugLog('ClientSubscription#recreateSubscriptionAndMonitoredItem');

    const monitoredItems_old = this.monitoredItems;

    this._publishEngine.unregisterSubscription(<number>this._subscriptionId);

    series(
      [
        this.__create_subscription.bind(this),

        (cb: ErrorCallback) => {
          const test = this._publishEngine.getSubscription(<number>this.subscriptionId);
          assert(test === this);

          // re-create monitored items

          const itemsToCreate: subscription_service.MonitoredItemCreateRequest[] = [];

          // eslint-disable-next-line guard-for-in
          for (const key in monitoredItems_old) {
            const monitoredItem = monitoredItems_old[key];
            assert(monitoredItem.monitoringParameters.clientHandle > 0);
            itemsToCreate.push(
              new subscription_service.MonitoredItemCreateRequest({
                itemToMonitor: monitoredItem.itemToMonitor,
                monitoringMode: monitoredItem.monitoringMode,
                requestedParameters: monitoredItem.monitoringParameters,
              })
            );
          }

          const createMonitorItemsRequest = new subscription_service.CreateMonitoredItemsRequest({
            subscriptionId: <number>this._subscriptionId,
            timestampsToReturn: TimestampsToReturn.Both, // self.timestampsToReturn,
            itemsToCreate: itemsToCreate,
          });

          this.session.createMonitoredItems(createMonitorItemsRequest, (err, response) => {
            if (!err && response) {
              assert(response instanceof subscription_service.CreateMonitoredItemsResponse);
              const monitoredItemResults = response.results;

              monitoredItemResults.forEach((monitoredItemResult, index) => {
                const clientHandle = itemsToCreate[index].requestedParameters.clientHandle;
                const monitoredItem = this.monitoredItems[clientHandle];

                if (monitoredItemResult.statusCode === StatusCodes.Good) {
                  monitoredItem.result = monitoredItemResult;
                  monitoredItem.monitoredItemId = monitoredItemResult.monitoredItemId;
                  monitoredItem.monitoringParameters.samplingInterval =
                    monitoredItemResult.revisedSamplingInterval;
                  monitoredItem.monitoringParameters.queueSize =
                    monitoredItemResult.revisedQueueSize;
                  monitoredItem.filterResult = monitoredItemResult.filterResult ?? undefined;

                  // istanbul ignore next
                  if (doDebug) {
                    debugLog('monitoredItemResult.statusCode = ' + monitoredItemResult.toString());
                  }
                } else {
                  // TODO: what should we do ?
                  debugLog(
                    'monitoredItemResult.statusCode = ' + monitoredItemResult.statusCode.toString()
                  );
                }
              });
            }
            cb(err);
          });
        },
      ],
      callback
    );
  }
  public recreateSubscriptionAndMonitoredItemP(): Promise<void> {
    return new Promise((res, rej) => {
      this.recreateSubscriptionAndMonitoredItem((err) => {
        if (err) {
          rej(err);
        } else {
          res();
        }
      });
    });
  }

  public toString() {
    let str = '';
    str += 'subscriptionId      :' + this.subscriptionId + '\n';
    str += 'publishingInterval  :' + this._publishingInterval + '\n';
    str += 'lifetimeCsount      :' + this.lifetimeCount + '\n';
    str += 'maxKeepAliveCount   :' + this.maxKeepAliveCount + '\n';
    return str;
  }

  public evaluateRemainingLifetime(): number {
    const subscription = this;
    const now = Date.now();
    const timeout = subscription._publishingInterval * subscription.lifetimeCount;
    const expiryTime = subscription.lastRequestSentTime + timeout;
    return Math.max(0, expiryTime - now);
  }

  // var thenify = require("thenify");

  // ClientSubscription.prototype.setPublishingMode = thenify.withCallback(ClientSubscription.prototype.setPublishingMode);
  // //xx ClientSubscription.prototype.monitor           = thenify.withCallback(ClientSubscription.prototype.monitor);
  // xx ClientSubscription.prototype.monitorItems      = thenify.withCallback(ClientSubscription.prototype.monitorItems);
  // ClientSubscription.prototype.recreateSubscriptionAndMonitoredItem =
  //              thenify.withCallback(ClientSubscription.prototype.recreateSubscriptionAndMonitoredItem);
  // ClientSubscription.prototype.terminate = thenify.withCallback(ClientSubscription.prototype.terminate);
}
