'use strict';
/**
 * @module opcua.client
 */
import { SafeEventEmitter } from '../eventemitter';
import { assert } from '../assert';
import { resolveNodeId, coerceNodeId, NodeId } from '../nodeid/nodeid';
import { OPCUAClientBase, OpcUaResponse, ErrorCallback, ResponseCallback } from './client_base';
// type-only: avoids a runtime cycle between client_session and opcua_client
import type { OPCUAClient } from './opcua_client';
import type { UserIdentity, UserIdentityInfo } from './user_identity';
import { describeUserIdentity, getSessionUserIdentityInfo } from './user_identity';
import { StatusCodes } from '../constants/raw_status_codes';

import { ICreateMonitoredItemsRequest } from '../generated/CreateMonitoredItemsRequest';
import { CreateMonitoredItemsResponse } from '../generated/CreateMonitoredItemsResponse';
import { ICreateSubscriptionRequest } from '../generated/CreateSubscriptionRequest';
import { CreateSubscriptionResponse } from '../generated/CreateSubscriptionResponse';
import { PublishResponse } from '../generated/PublishResponse';
import { ActivateSessionRequest } from '../generated/ActivateSessionRequest';
import { CreateSessionRequest } from '../generated/CreateSessionRequest';
import { CloseSessionRequest } from '../generated/CloseSessionRequest';
import { IPublishRequest } from '../generated/PublishRequest';
import { IRepublishRequest } from '../generated/RepublishRequest';
import { RepublishResponse } from '../generated/RepublishResponse';
import { IDeleteMonitoredItemsRequest } from '../generated/DeleteMonitoredItemsRequest';
import { IModifyMonitoredItemsRequest } from '../generated/ModifyMonitoredItemsRequest';
import { ModifyMonitoredItemsResponse } from '../generated/ModifyMonitoredItemsResponse';
import { IDeleteSubscriptionsRequest } from '../generated/DeleteSubscriptionsRequest';
import { ITransferSubscriptionsRequest } from '../generated/TransferSubscriptionsRequest';

import { ClientSidePublishEngine } from './client_publish_engine';
import type { ClientSubscription } from './ClientSubscription';
import { ClientSessionKeepAliveManager } from './client_session_keepalive_manager';

import { UInt32, StatusCode } from '../basic-types';
import { CallMethodRequest } from '../generated/CallMethodRequest';
import { CallMethodResult } from '../generated/CallMethodResult';
import { Argument } from '../generated/Argument';

import { AttributeIds, ReferenceTypeIds } from '../constants/';
import { DataType } from '../variant/DataTypeEnum';

import { DataValue } from '../data-value';
import { Variant } from '../variant';

// var makeNodeClassMask = require("node-opcua-data-model").makeNodeClassMask;

import * as subscription_service from '../service-subscription';
import * as read_service from '../service-read';
import * as historizing_service from '../service-history';
import * as browse_service from '../service-browse';
import * as write_service from '../service-write';
import * as call_service from '../service-call';
import * as query_service from '../service-query';
import * as translate_service from '../service-translate-browse-path';

import * as utils from '../utils';
import { doDebug, debugLog } from '../common/debug';
import { NodeClass } from '../generated/NodeClass';
import { DiagnosticInfo } from '../data-model';
import { ReferenceDescription, BrowseDescription } from '../service-browse';
import { RequestHeader } from '../generated/RequestHeader';
import { IBrowseDescription } from '../generated/BrowseDescription';
import { RegisterNodesRequest } from '../generated/RegisterNodesRequest';
import { RegisterNodesResponse } from '../generated/RegisterNodesResponse';
import { UnregisterNodesRequest } from '../generated/UnregisterNodesRequest';
import { UnregisterNodesResponse } from '../generated/UnregisterNodesResponse';
import { TransferSubscriptionsResponse } from '../service-subscription';
import {
  IModifySubscriptionRequest,
  ISetMonitoringModeRequest,
  SignatureData,
  IReadValueId,
  ServerState,
  NodeIdType,
  BrowseDirection,
} from '../generated';
import { IEncodable } from '../factory/factories_baseobject';
import { findBasicDataType } from './find_basic_datatype';

/*
export interface BrowseDescription {
    nodeId?: NodeId; // The id of the node to browse.
    browseDirection?: BrowseDirection; // The direction of the references to return.
    referenceTypeId?: NodeId;  // The type of references to return.Specifies the NodeId of the ReferenceType to follow.
    // Only instances of this ReferenceType or its subtype are returned.
    // If not specified then all ReferenceTypes are returned and includeSubtypes is ignored.
    includeSubtypes?: boolean; // Includes subtypes of the reference type.
    nodeClassMask?: UInt32;  // A mask indicating which node classes to return. 0 means return all nodes.
    resultMask?: UInt32; // } A mask indicating which fields in the ReferenceDescription should be returned in the results.
}
*/

/**
 * default reference type used when browse descriptions are coerced from a
 * plain node id: HierarchicalReferences. Hoisted so that browsing many nodes
 * does not allocate a new NodeId for every call.
 */
const hierarchicalReferencesNodeId = new NodeId(
  NodeIdType.Numeric,
  ReferenceTypeIds.HierarchicalReferences
);

function coerceReadValueId(node: string | NodeId | IReadValueId) {
  if (typeof node === 'string' || node instanceof NodeId) {
    return new read_service.ReadValueId({
      nodeId: resolveNodeId(node),
      attributeId: AttributeIds.Value,
    });
  } else {
    return new read_service.ReadValueId(node);
  }
}

export interface ClientSessionEvent {
  session_activated: () => void;
  session_closed: (status: StatusCode) => void;
  keepalive: (state: ServerState) => void;
  keepalive_failure: () => void;
  /**
   * raised when the session has been repaired after a reconnection: the secure
   * channel has been re-established, the session re-activated or re-created, and
   * its subscriptions transferred/republished.
   *
   * Notes:
   * - raised per session, as soon as that session has been repaired: if another
   *   session of the same client fails to be repaired afterwards, the client is
   *   disconnected and this session closed.
   * - subscriptions are repaired on a best-effort basis: a subscription that
   *   could not be recreated or republished does not prevent this event.
   */
  session_restored: () => void;
}

/**
 * @class ClientSession
 * @param client {OPCUAClient}
 * @constructor
 */
export class ClientSession extends SafeEventEmitter<ClientSessionEvent> {
  get client() {
    return this._client;
  }

  set client(cli: OPCUAClientBase | null) {
    this._client = cli;
  }

  /**
   * true once the session is permanently unusable: the application closed it, the client gave
   * up reconnecting, or it could not be restored. `session_closed` is emitted when it becomes true.
   */
  get closed() {
    return this._closed;
  }

  set closed(closed: boolean) {
    this._closed = closed;
  }

  constructor(client: OPCUAClientBase) {
    super();
    this._closeEventHasBeenEmmitted = false;
    this._client = client;
    this._closed = false;
  }

  /**
   * the endpoint on which this session is operating
   * @property endpoint
   * @type {EndpointDescription}
   */
  public get endpoint() {
    return this._client?.endpoint;
  }

  public get timeout(): number {
    return this._timeout;
  }

  public set timeout(t: number) {
    this._timeout = t;
  }

  public get subscriptionCount(): number {
    return this._publishEngine ? this._publishEngine.subscriptionCount : 0;
  }

  public get isReconnecting() {
    return this._client ? this._client.isReconnecting : false;
  }

  protected static emptyUint32Array = new Uint32Array(0);

  protected static readonly allAttributeIds = Object.values(read_service.AttributeIds).filter(
    (v) => Number.isInteger(v) && (v as number) !== read_service.AttributeIds.INVALID
  ) as read_service.AttributeIds[];

  /**
   * the user this session acts on behalf of, as of its last successful activation, without
   * secrets. `undefined` while the session has never been activated; it stays readable after the
   * session has been closed (see {@link closed}).
   *
   * The credentials themselves are kept internally: every re-activation (e.g. after a connection
   * loss) has to replay them, since a Server rejects an ActivateSession that moves a Session to a
   * new SecureChannel with a different UserTokenType.
   */
  get userIdentity(): UserIdentity | undefined {
    const userIdentityInfo = getSessionUserIdentityInfo(this);
    return userIdentityInfo === undefined ? undefined : describeUserIdentity(userIdentityInfo);
  }

  /**
   * activates the session with another user identity, see OPCUAClient#changeSessionIdentity.
   * On failure the session keeps its previous identity.
   */
  public changeIdentity(userIdentityInfo: UserIdentityInfo | null, callback: ErrorCallback): void {
    if (!this._client) {
      return callback(new Error('the session is not attached to a client'));
    }
    (this._client as OPCUAClient).changeSessionIdentity(this, { userIdentityInfo }, (err) =>
      callback(err ?? null)
    );
  }

  public changeIdentityP(userIdentityInfo: UserIdentityInfo | null): Promise<void> {
    return new Promise((res, rej) => {
      this.changeIdentity(userIdentityInfo, (err) => (err ? rej(err) : res()));
    });
  }

  serverCertificate?: Uint8Array;
  serverNonce?: Uint8Array;
  serverSignature?: SignatureData;
  /**
   * ECC session ephemeral keys (Part 6 §6.8.2) by ECDHPolicyUri: the latest
   * server EphemeralKey received via AdditionalHeader, plus whether it was
   * already consumed by an EccEncryptedSecret (servers reject reuse).
   */
  serverEccEphemeralKeys?: Record<string, import('./ecc_session_handshake').SessionEphemeralKey>;
  authenticationToken?: NodeId /* | ExpandedNodeId*/;
  sessionId: any;
  name: any;
  protected _closeEventHasBeenEmmitted: boolean;
  protected _client: OPCUAClientBase | null;
  protected _publishEngine?: ClientSidePublishEngine;
  protected _closed: boolean;
  protected _requestedMaxReferencesPerNode = 10000;
  protected _keepAliveManager?: ClientSessionKeepAliveManager;

  protected lastRequestSentTime = 0;
  protected _lastResponseReceivedTime = 0;
  protected _timeout = 0;
  protected _namespaceArray: string[] | undefined;

  get lastResponseReceivedTime() {
    return this._lastResponseReceivedTime;
  }

  public static coerceBrowseDescription(
    data: string | NodeId | IBrowseDescription
  ): BrowseDescription {
    if (typeof data === 'string' || data instanceof NodeId) {
      return ClientSession.coerceBrowseDescription({
        nodeId: coerceNodeId(data),
        includeSubtypes: true,
        browseDirection: BrowseDirection.Forward,
        nodeClassMask: 0,
        resultMask: 63,
        referenceTypeId: hierarchicalReferencesNodeId,
      });
    } else {
      data.nodeId = resolveNodeId(data.nodeId);
      data.referenceTypeId = resolveNodeId(data.referenceTypeId);
      return new browse_service.BrowseDescription(data);
    }
  }

  /**
   * @method getPublishEngine
   * @return {ClientSidePublishEngine}
   */
  getPublishEngine(): ClientSidePublishEngine {
    if (!this._publishEngine) {
      this._publishEngine = new ClientSidePublishEngine(this);
    }

    return this._publishEngine;
  }

  /**
   * browse a node or an array of nodes.
   *
   * @method browse
   * @async
   *
   * @example:
   *
   * form1:
   *
   *    ``` javascript
   *    session.browse("RootFolder",function(err,results,diagnostics) {} );
   *    ```
   *
   * form2:
   *
   *    ``` javascript
   *    var browseDescription = {
   *       nodeId: "ObjectsFolder",
   *       referenceTypeId: "Organizes",
   *       browseDirection: BrowseDirection.Inverse,
   *       includeSubtypes: true,
   *       nodeClassMask: 0,
   *       resultMask: 63
   *    }
   *    session.browse(browseDescription,function(err,browseResults,diagnostics) {} );
   *    ```
   *
   * form3:
   *
   *    ``` javascript
   *    session.browse([ "RootFolder", "ObjectsFolder"],function(err,browseResults,diagnostics) {
   *       assert(browseResults.length === 2);
   *    });
   *    ```
   *
   * form4:
   *
   *   ``` javascript
   *    var browseDescriptions = [
   *      {
   *          nodeId: "ObjectsFolder",
   *          referenceTypeId: "Organizes",
   *          browseDirection: BrowseDirection.Inverse,
   *          includeSubtypes: true,
   *          nodeClassMask: 0,
   *          resultMask: 63
   *      }
   *    ]
   *    session.browse(browseDescription,function(err,browseResults,diagnostics) {} );
   *    ```
   *
   * @param nodeToBrowse {String|BrowseDescription|Array[BrowseDescription]}
   * @param callback {Function}
   * @param callback.err {Error|null}
   * @param callback.results         {BrowseResult[]|BrowseResult}  an array containing the BrowseResult of each BrowseDescription.
   * @param callback.diagnosticInfos {DiagnosticInfo}  an array containing the BrowseResult of each BrowseDescription.
   */

  browse(
    nodesToBrowse:
      | string
      | string[]
      | NodeId
      | NodeId[]
      | IBrowseDescription
      | IBrowseDescription[],
    callback: ResponseCallback<browse_service.BrowseResult[], any>
  ) {
    assert(Number.isFinite(this._requestedMaxReferencesPerNode));
    assert('function' === typeof callback);

    if (!Array.isArray(nodesToBrowse)) {
      (<any>nodesToBrowse) = [nodesToBrowse];
    }

    // eslint-disable-next-line @typescript-eslint/unbound-method
    nodesToBrowse = (<any>nodesToBrowse).map(ClientSession.coerceBrowseDescription);

    const request = new browse_service.BrowseRequest({
      nodesToBrowse: <BrowseDescription[]>nodesToBrowse,
      requestedMaxReferencesPerNode: this._requestedMaxReferencesPerNode,
    });

    this.performMessageTransaction<browse_service.BrowseResult>(request, (err, response) => {
      let i: number, r: browse_service.BrowseResult;

      /* istanbul ignore next */
      if (err) {
        return callback(err, undefined, response);
      }

      /* istanbul ignore next */
      if (!response || !(response instanceof browse_service.BrowseResponse)) {
        return callback(new Error('Internal Error'));
      }

      if (this._requestedMaxReferencesPerNode > 0) {
        for (i = 0; i < response.results.length; i++) {
          r = response.results[i];

          /* istanbul ignore next */
          if (r.references && r.references.length > this._requestedMaxReferencesPerNode) {
            console.log(
              "warning BrowseResponse : server didn't take into account our requestedMaxReferencesPerNode "
            );
            console.log(
              '        self.requestedMaxReferencesPerNode= ' + this._requestedMaxReferencesPerNode
            );
            console.log(
              '        got ' +
                r.references.length +
                'for ' +
                (nodesToBrowse as any[])[i].nodeId.toString()
            );
            console.log('        continuationPoint ', r.continuationPoint);
          }
        }
      }
      for (i = 0; i < response.results.length; i++) {
        r = response.results[i];
        r.references = r.references || [];
      }

      return callback(null, response.results, response.diagnosticInfos);
    });
  }
  browseP(
    nodesToBrowse: string | string[] | NodeId | NodeId[] | IBrowseDescription | IBrowseDescription[]
  ): Promise<{
    results: browse_service.BrowseResult[];
    diagnosticInfos: DiagnosticInfo[] | browse_service.BrowseResponse;
  }> {
    return new Promise((res, rej) => {
      this.browse(nodesToBrowse, (err, results, diagnosticInfos) => {
        if (err || !results) {
          rej(err);
        } else {
          res({ results, diagnosticInfos });
        }
      });
    });
  }

  /**
   * This Service is used to request the next set of Browse or BrowseNext
   * response information that is too large to be sent in a single response
   * @param continuationPoints  A list of Server-defined opaque values that represent continuation points.
   *                            The value for a continuation point was returned to the Client in a previous Browse or BrowseNext response.
   * @param releaseContinuationPoints
   *                              TRUE passed continuationPoints shall be reset to free resources in the Server.
   *                                   The continuation points are released and the results and diagnosticInfos arrays are empty.
   *                              FALSE passed continuationPoints shall be used to get the next set of browse information.
   *
   *                              After receiving the last browse results with browseNext the resources on
   *                              the server are freed automatically, no additional browseNext call with FALSE is necessary
   * @param callback
   */
  browseNext(
    continuationPoints: Uint8Array | Uint8Array[],
    releaseContinuationPoints: boolean = false,
    callback: ResponseCallback<
      browse_service.BrowseResult[],
      DiagnosticInfo[] | browse_service.BrowseNextResponse
    >
  ) {
    assert('function' === typeof callback);

    if (!Array.isArray(continuationPoints)) {
      (<any>continuationPoints) = [continuationPoints];
    }

    const request = new browse_service.BrowseNextRequest({
      continuationPoints: continuationPoints as Uint8Array[],
      releaseContinuationPoints: releaseContinuationPoints,
    });

    this.performMessageTransaction(request, (err, response) => {
      let i: number, r: browse_service.BrowseResult;
      if (err || !response) {
        return callback(err, undefined, response);
      }

      assert(response instanceof browse_service.BrowseNextResponse);

      if (this._requestedMaxReferencesPerNode > 0) {
        for (i = 0; i < response.results.length; i++) {
          r = response.results[i];

          if (r.references && r.references.length > this._requestedMaxReferencesPerNode) {
            console.log(
              "warning BrowseResponse : server didn't take into account our requestedMaxReferencesPerNode "
            );
            console.log(
              '        self.requestedMaxReferencesPerNode= ' + this._requestedMaxReferencesPerNode
            );
            console.log('        got ' + r.references.length + 'for continuation point');
            console.log('        continuationPoint ', r.continuationPoint);
          }
        }
      }
      for (i = 0; i < response.results.length; i++) {
        r = response.results[i];
        r.references = r.references || [];
      }

      return callback(null, response.results, response.diagnosticInfos);
    });
  }
  browseNextP(
    continuationPoints: Uint8Array | Uint8Array[],
    releaseContinuationPoints: boolean = false
  ): Promise<{
    results: browse_service.BrowseResult[];
    diagnosticInfos: DiagnosticInfo[] | browse_service.BrowseNextResponse;
  }> {
    return new Promise((res, rej) => {
      this.browseNext(
        continuationPoints,
        releaseContinuationPoints,
        (err, results, diagnosticInfos) => {
          if (err || !results) {
            rej(err);
          } else {
            res({ results, diagnosticInfos: diagnosticInfos! });
          }
        }
      );
    });
  }

  /**
   * @method readVariableValue
   * @async
   * @example:
   *
   *     session.readVariableValue("ns=2;s=Furnace_1.Temperature",function(err,dataValue,diagnostics) {
   *        if(err) { return callback(err); }
   *        if (dataValue.statusCode === opcua.StatusCodes.Good) {
   *        }
   *        console.log(dataValue.toString());
   *        callback();
   *     });
   *
   * @param nodes  {ReadValueId[]} - the read value id
   * @param {Function} callback -   the callback function
   * @param callback.err {object|null} the error if write has failed or null if OK
   * @param callback.results {DataValue[]} - an array of dataValue each read
   * @param callback.diagnosticInfos {DiagnosticInfo[]} - the diagnostic info.
   *
   *
   *
   * @example
   *
   * - read a single node :
   *
   *   session.readVariableValue("ns=0;i=2257",function(err,dataValue) {
   *      if (!err) {
   *         console.log(dataValue.toString());
   *      }
   *   });
   *
   * - read a array of nodes
   *   session.readVariableValue(["ns=0;i=2257","ns=0;i=2258"],function(err,dataValues) {
   *      if (!err) {
   *         console.log(dataValues[0].toString());
   *         console.log(dataValues[1].toString());
   *      }
   *   });
   *
   *
   */

  public readVariableValue(
    nodes: string | NodeId | read_service.ReadValueId,
    callback: ResponseCallback<DataValue, DiagnosticInfo>
  ): void;
  public readVariableValue(
    nodes: string[] | NodeId[] | read_service.ReadValueId[],
    callback: ResponseCallback<DataValue[], DiagnosticInfo[]>
  ): void;
  public readVariableValue(
    nodes:
      | string
      | string[]
      | NodeId
      | NodeId[]
      | read_service.ReadValueId
      | read_service.ReadValueId[],
    callback:
      | ResponseCallback<DataValue, DiagnosticInfo>
      | ResponseCallback<DataValue[], DiagnosticInfo[]>
  ): void {
    assert('function' === typeof callback);

    const isArr = Array.isArray(nodes);
    if (!isArr) {
      nodes = <string[] | read_service.ReadValueId[]>[nodes];
    }

    let nodesToRead = [];

    nodesToRead = (<any[]>nodes).map(coerceReadValueId);

    const request = new read_service.ReadRequest({
      nodesToRead: nodesToRead,
      timestampsToReturn: read_service.TimestampsToReturn.Neither,
    });

    assert((<any[]>nodes).length === request.nodesToRead.length);

    this.performMessageTransaction(
      request,
      (err: Error | null, response?: read_service.ReadResponse) => {
        /* istanbul ignore next */
        if (err) {
          return (callback as ResponseCallback<any, any>)(err);
        }

        if (!(response instanceof read_service.ReadResponse)) {
          return callback(new Error('Internal Error'));
        }

        if (
          response.responseHeader.serviceResult &&
          response.responseHeader.serviceResult.isNot(StatusCodes.Good)
        ) {
          return (callback as ResponseCallback<any, any>)(
            new Error(response.responseHeader.serviceResult.toString())
          );
        }
        assert(response instanceof read_service.ReadResponse);
        assert((<any[]>nodes).length === response.results.length);

        response.results = response.results || [];
        response.diagnosticInfos = response.diagnosticInfos || [];

        if (isArr) {
          (callback as ResponseCallback<DataValue[], DiagnosticInfo[]>)(
            null,
            response.results,
            response.diagnosticInfos
          );
        } else {
          (callback as ResponseCallback<DataValue, DiagnosticInfo>)(
            null,
            response.results[0],
            response.diagnosticInfos[0]
          );
        }
      }
    );
  }
  public readVariableValueP(
    nodes: string | NodeId | read_service.ReadValueId
  ): Promise<{ value: DataValue; diagnosticInfos: DiagnosticInfo }>;
  public readVariableValueP(
    nodes: string[] | NodeId[] | read_service.ReadValueId[]
  ): Promise<{ value: DataValue[]; diagnosticInfos: DiagnosticInfo[] }>;
  public readVariableValueP(
    nodes:
      | string
      | string[]
      | NodeId
      | NodeId[]
      | read_service.ReadValueId
      | read_service.ReadValueId[]
  ): Promise<
    | { value: DataValue; diagnosticInfos: DiagnosticInfo }
    | { value: DataValue[]; diagnosticInfos: DiagnosticInfo[] }
  > {
    return new Promise((res, rej) => {
      this.readVariableValue(nodes as any, (err, value, diagnosticInfos) => {
        if (err) {
          rej(err);
        } else {
          res({ value, diagnosticInfos } as
            | { value: DataValue; diagnosticInfos: DiagnosticInfo }
            | { value: DataValue[]; diagnosticInfos: DiagnosticInfo[] });
        }
      });
    });
  }

  /**
   * @method readHistoryValue
   * @async
   *
   * @param nodes  {ReadValueId[]} - the read value id
   * @param start - the starttime in UTC format
   * @param end - the endtime in UTC format
   * @param {Function} callback -   the callback function
   * @param callback.err {object|null} the error if write has failed or null if OK
   * @param callback.results {DataValue[]} - an array of dataValue each read
   * @param callback.diagnosticInfos {DiagnosticInfo[]} - the diagnostic infos.
   */

  public readHistoryValue(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details: historizing_service.ReadRawModifiedDetails,
    callback: ResponseCallback<historizing_service.HistoryReadModifiedResult[], DiagnosticInfo[]>
  ): void;
  public readHistoryValue(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details: historizing_service.ReadProcessedDetails,
    callback: ResponseCallback<historizing_service.HistoryReadRawResult[], DiagnosticInfo[]>
  ): void;
  public readHistoryValue(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details: historizing_service.ReadEventDetails,
    callback: ResponseCallback<historizing_service.HistoryReadEventResult[], DiagnosticInfo[]>
  ): void;
  public readHistoryValue(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details:
      | historizing_service.ReadEventDetails
      | historizing_service.ReadRawModifiedDetails
      | historizing_service.ReadProcessedDetails,
    callback:
      | ResponseCallback<historizing_service.HistoryReadEventResult[], DiagnosticInfo[]>
      | ResponseCallback<historizing_service.HistoryReadRawResult[], DiagnosticInfo[]>
      | ResponseCallback<historizing_service.HistoryReadModifiedResult[], DiagnosticInfo[]>
  ): void {
    assert('function' === typeof callback);

    const nodesToRead: historizing_service.HistoryReadValueId[] = [];
    for (const node of nodes as any[]) {
      nodesToRead.push(
        new historizing_service.HistoryReadValueId({
          nodeId: resolveNodeId(node),
          // indexRange: null,
          // dataEncoding: new QualifiedName({ namespaceIndex: 0, name: undefined }),
          // continuationPoint: null
        })
      );
    }

    const request = new historizing_service.HistoryReadRequest({
      nodesToRead: nodesToRead,
      historyReadDetails: details,
      timestampsToReturn: read_service.TimestampsToReturn.Both,
      releaseContinuationPoints: false,
    });

    assert((nodes as any[]).length === request.nodesToRead.length);
    this.performMessageTransaction<historizing_service.HistoryReadResponse>(
      request,
      (err, response) => {
        if (err) {
          return callback(err);
        }

        if (!response) {
          throw new Error('internal error');
        }

        if (
          response.responseHeader.serviceResult &&
          response.responseHeader.serviceResult.isNot(StatusCodes.Good)
        ) {
          return callback(new Error(response.responseHeader.serviceResult.toString()));
        }

        assert((nodes as any[]).length === response.results.length);

        (callback as ResponseCallback<historizing_service.HistoryReadResult[], DiagnosticInfo[]>)(
          null,
          response.results,
          response.diagnosticInfos
        );
      }
    );
  }

  public readHistoryValueP(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details: historizing_service.ReadRawModifiedDetails
  ): Promise<{
    value:
      | historizing_service.HistoryReadRawResult[]
      | historizing_service.HistoryReadModifiedResult[];
    diagnosticInfos: DiagnosticInfo[];
  }>;
  public readHistoryValueP(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details: historizing_service.ReadProcessedDetails
  ): Promise<{
    value: historizing_service.HistoryReadRawResult[];
    diagnosticInfo: DiagnosticInfo[];
  }>;
  public readHistoryValueP(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details: historizing_service.ReadEventDetails
  ): Promise<{
    value: historizing_service.HistoryReadEventResult[];
    diagnosticInfo: DiagnosticInfo[];
  }>;
  public readHistoryValueP(
    nodes: string[] | NodeId[] | historizing_service.HistoryReadValueId[],
    details:
      | historizing_service.ReadEventDetails
      | historizing_service.ReadRawModifiedDetails
      | historizing_service.ReadProcessedDetails
  ) {
    return new Promise((res, rej) => {
      this.readHistoryValue(
        nodes,
        details as historizing_service.ReadRawModifiedDetails,
        (err, value, diagnosticInfos) => {
          if (err) {
            rej(err);
          } else {
            res({ value, diagnosticInfos });
          }
        }
      );
    });
  }

  /**
   * @async
   *
   * @param nodes  {ReadValueId[]} - the read value id
   * @parma details request details (note that isReadModified will be set to false)
   * @param {Function} callback -   the callback function
   * @param callback.err {object|null} the error if write has failed or null if OK
   * @param callback.results {DataValue[]} - an array of dataValue each read
   * @param callback.diagnosticInfos {DiagnosticInfo[]} - the diagnostic infos.
   */

  public readHistoryRawValue(
    nodes: string | NodeId | read_service.ReadValueId,
    details: historizing_service.ReadRawModifiedDetails,
    callback: ResponseCallback<historizing_service.HistoryReadRawResult, DiagnosticInfo>
  ): void;
  public readHistoryRawValue(
    nodes: string[] | NodeId[] | read_service.ReadValueId[],
    details: historizing_service.ReadRawModifiedDetails,
    callback: ResponseCallback<historizing_service.HistoryReadRawResult[], DiagnosticInfo[]>
  ): void;
  public readHistoryRawValue(
    nodes:
      | string
      | string[]
      | NodeId
      | NodeId[]
      | read_service.ReadValueId
      | read_service.ReadValueId[],
    details: historizing_service.ReadRawModifiedDetails,
    callback:
      | ResponseCallback<historizing_service.HistoryReadRawResult, DiagnosticInfo>
      | ResponseCallback<historizing_service.HistoryReadRawResult[], DiagnosticInfo[]>
  ): void {
    assert('function' === typeof callback);
    const isArr = Array.isArray(nodes);
    if (!isArr) {
      nodes = [<any>nodes];
    }

    details.isReadModified = false;

    this.readHistoryValue(nodes as string[], details, (error, value, diagnosticInfos) => {
      if (isArr) {
        (
          callback as ResponseCallback<
            historizing_service.HistoryReadRawResult[],
            DiagnosticInfo[] | undefined
          >
        )(error, value, diagnosticInfos);
      } else {
        (
          callback as ResponseCallback<
            historizing_service.HistoryReadRawResult,
            DiagnosticInfo | undefined
          >
        )(error, value?.[0], diagnosticInfos?.[0]);
      }
    });
  }
  public readHistoryValueRawP(
    nodes: string | NodeId | read_service.ReadValueId,
    details: historizing_service.ReadRawModifiedDetails
  ): Promise<{ value: historizing_service.HistoryReadResult; diagnosticInfos: DiagnosticInfo }>;
  public readHistoryValueRawP(
    nodes: string[] | NodeId[] | read_service.ReadValueId[],
    details: historizing_service.ReadRawModifiedDetails
  ): Promise<{ value: historizing_service.HistoryReadResult[]; diagnosticInfos: DiagnosticInfo[] }>;
  public readHistoryValueRawP(
    nodes:
      | string
      | string[]
      | NodeId
      | NodeId[]
      | read_service.ReadValueId
      | read_service.ReadValueId[],
    details: historizing_service.ReadRawModifiedDetails
  ): Promise<
    | { value: historizing_service.HistoryReadResult; diagnosticInfos: DiagnosticInfo }
    | { value: historizing_service.HistoryReadResult[]; diagnosticInfos: DiagnosticInfo[] }
  > {
    return new Promise((res, rej) => {
      this.readHistoryRawValue(nodes as any, details, (err, value, diagnosticInfos) => {
        if (err) {
          rej(err);
        } else {
          res({ value: value as any, diagnosticInfos: diagnosticInfos as any });
        }
      });
    });
  }

  /**
   * @async
   * @method write
   * @param nodesToWrite {Array.<WriteValue>}  - the array of value to write. One or more elements.
   *
   * @param {Function} callback -   the callback function
   * @param callback.err {object|null} the error if write has failed or null if OK
   * @param callback.statusCodes {StatusCode[]} - an array of status code of each write
   * @param callback.diagnosticInfos {DiagnosticInfo[]} - the diagnostic infos.
   * @async
   *
   * @example
   *
   *     const nodesToWrite = [
   *     {
   *          nodeId: "ns=1;s=SetPoint1",
   *          attributeId: opcua.AttributeIds.Value,
   *          value: {
   *             statusCode: Good,
   *             value: {
   *               dataType: opcua.DataType.Double,
   *               value: 100.0
   *             }
   *          }
   *     },
   *     {
   *          nodeId: "ns=1;s=SetPoint2",
   *          attributeId: opcua.AttributeIds.Value,
   *          value: {
   *             statusCode: Good,
   *             value: {
   *               dataType: opcua.DataType.Double,
   *               value: 45.0
   *             }
   *          }
   *     }
   *     ];
   *     session.write(nodesToWrite,function (err,statusCodes) {
   *       if(err) { return callback(err);}
   *       //
   *     });
   *
   * @method write
   * @param nodeToWrite {WriteValue}  - the value to write
   * @param {Function} callback -   the callback function
   * @param callback.err {object|null} the error if write has failed or null if OK
   * @param callback.statusCode {StatusCodes} - the status code of the write
   * @async
   *
   * @example
   *
   *     const nodeToWrite = {
   *          nodeId: "ns=1;s=SetPoint",
   *          attributeId: opcua.AttributeIds.Value,
   *          value: {
   *             statusCode: Good,
   *             value: {
   *               dataType: opcua.DataType.Double,
   *               value: 100.0
   *             }
   *          }
   *     };
   *     session.write(nodeToWrite,function (err,statusCode) {
   *       if(err) { return callback(err);}
   *       //
   *     });
   *
   *
   * @method write
   * @param nodeToWrite {WriteValue}  - the value to write
   * @return Promise<StatusCode>
   * @async
   *
   * @example
   *   session.write(nodeToWrite).then(function(statusCode) { });
   *
   * @example
   *   const statusCode = await session.write(nodeToWrite);
   *
   * @method write
   * @param nodesToWrite {Array<WriteValue>}  - the value to write
   * @return Promise<Array<StatusCode>>
   * @async
   *
   * @example
   *   session.write(nodesToWrite).then(function(statusCodes) { });
   *
   * @example
   *   const statusCodes = await session.write(nodesToWrite);
   */
  write(
    nodesToWrite: write_service.WriteValue[],
    callback: ResponseCallback<StatusCode[], DiagnosticInfo[]>
  ): void;
  write(
    nodesToWrite: write_service.WriteValue,
    callback: ResponseCallback<StatusCode, DiagnosticInfo[]>
  ): void;
  write(
    nodesToWrite: write_service.WriteValue[] | write_service.WriteValue,
    callback:
      | ResponseCallback<StatusCode[], DiagnosticInfo[]>
      | ResponseCallback<StatusCode, DiagnosticInfo[]>
  ) {
    assert('function' === typeof callback);
    const isArray = Array.isArray(nodesToWrite);
    if (!isArray) {
      nodesToWrite = <write_service.WriteValue[]>[nodesToWrite];
    }

    const request = new write_service.WriteRequest({
      nodesToWrite: <write_service.WriteValue[]>nodesToWrite,
    });

    this.performMessageTransaction<write_service.WriteResponse>(request, (err, response) => {
      /* istanbul ignore next */
      if (err) {
        return callback(err, response as undefined);
      }

      if (!response) {
        throw new Error('internal error');
      }

      if (
        response.responseHeader.serviceResult &&
        response.responseHeader.serviceResult.isNot(StatusCodes.Good)
      ) {
        return callback(new Error(response.responseHeader.serviceResult.toString()));
      }
      assert(response instanceof write_service.WriteResponse);
      assert((<write_service.WriteValue[]>nodesToWrite).length === response.results.length);
      (callback as ResponseCallback<any, any>)(
        null,
        isArray ? response.results : response.results[0],
        response.diagnosticInfos
      );
    });
  }
  public writeP(nodesToWrite: write_service.WriteValue): Promise<StatusCode>;
  public writeP(nodesToWrite: write_service.WriteValue[]): Promise<StatusCode[]>;
  public writeP(
    nodesToWrite: write_service.WriteValue[] | write_service.WriteValue
  ): Promise<StatusCode[] | StatusCode> {
    return new Promise((res, rej) => {
      this.write(nodesToWrite as write_service.WriteValue[], (err, status) => {
        if (err) {
          rej(err);
        } else {
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
          res(status!);
        }
      });
    });
  }

  /**
   *
   * @async
   * @method writeSingleNode
   * @param nodeId  {NodeId}  - the node id of the node to write
   * @param value   {Variant} - the value to write
   * @param callback   {Function}
   * @param callback.err {object|null} the error if write has failed or null if OK
   * @param callback.statusCode {StatusCode} - the status code of the write
   * @param callback.diagnosticInfo {DiagnosticInfo} the diagnostic info.
   */
  writeSingleNode(
    nodeId: NodeId,
    value: Variant,
    callback: (err: Error | null, sc?: StatusCode, di?: DiagnosticInfo) => void
  ) {
    assert('function' === typeof callback);

    const nodesToWrite = [];

    nodesToWrite.push(
      new write_service.WriteValue({
        nodeId: resolveNodeId(nodeId),
        attributeId: read_service.AttributeIds.Value,
        value: new DataValue({ value: value }),
      })
    );
    this.write(nodesToWrite, (err, statusCodes, diagnosticInfos) => {
      /* istanbul ignore next */
      if (err) {
        return callback(err);
      }

      assert(statusCodes!.length === 1);
      const diagnosticInfo = diagnosticInfos ? diagnosticInfos[0] : undefined;
      callback(null, statusCodes![0], diagnosticInfo);
    });
  }
  writeSingleNodeP(
    nodeId: NodeId,
    value: Variant
  ): Promise<{ status: StatusCode; diagnosticInfos?: DiagnosticInfo }> {
    return new Promise((res, rej) => {
      this.writeSingleNode(nodeId, value, (err, status, diagnosticInfos) => {
        if (err || !status) {
          rej(err);
        } else {
          res({ status, diagnosticInfos });
        }
      });
    });
  }

  protected composeResult(
    nodes: NodeId[],
    nodesToRead: read_service.ReadValueId[],
    dataValues: DataValue[]
  ) {
    assert(nodesToRead.length === dataValues.length);
    let i = 0,
      c = 0;
    const results = [];
    let dataValue: DataValue, k;
    for (let n = 0; n < nodes.length; n++) {
      const node = nodes[n];
      const data: any = {};
      data.node = node;
      let addedProperty = 0;
      for (i = 0; i < ClientSession.allAttributeIds.length; i++) {
        dataValue = dataValues[c];
        c++;
        if (!dataValue.statusCode || dataValue.statusCode.equals(StatusCodes.Good)) {
          k = utils.lowerFirstLetter(AttributeIds[ClientSession.allAttributeIds[i]]);
          data[k] = dataValue.value ? dataValue.value.value : null;
          addedProperty += 1;
        }
      }
      if (addedProperty > 0) {
        data.statusCode = StatusCodes.Good;
      } else {
        data.nodeId = resolveNodeId(node);
        data.statusCode = StatusCodes.BadNodeIdUnknown;
      }
      results.push(data);
    }
    return results;
  }

  /**
   * @method readAllAttributes
   *
   * @example:
   *
   *    ``` javascript
   *    session.readAllAttributes("ns=2;s=Furnace_1.Temperature",function(err,data) {
   *       if(!data.statusCode || data.statusCode === StatusCode.Good) {
   *          console.log(" nodeId      = ",data.nodeId.toString());
   *          console.log(" browseName  = ",data.browseName.toString());
   *          console.log(" description = ",data.description.toString());
   *          console.log(" value       = ",data.value.toString()));
   *
   *       }
   *    });
   *    ```
   *
   * @async
   * @param nodes                  {NodeId|NodeId[]} - nodeId to read or an array of nodeId to read
   * @param callback              {Function} - the callback function
   * @param callback.err                  {Error|null} - the error or null if the transaction was OK
   * @param callback.data                  {[]} a json object with the node attributes
   * @param callback.data.statusCode      {StatusCodes}
   * @param callback.data.nodeId          {NodeId}
   * @param callback.data.<attribute>     {*}
   *
   */

  readAllAttributes(nodes: NodeId, callback: ResponseCallback<any>): void;
  readAllAttributes(nodes: NodeId[], callback: ResponseCallback<any[]>): void;
  readAllAttributes(nodes: NodeId | NodeId[], callback: ResponseCallback<any[] | any>) {
    assert('function' === typeof callback);
    const isArray = Array.isArray(nodes);
    if (!isArray) {
      nodes = <NodeId[]>[nodes];
    }

    const nodesToRead: read_service.ReadValueId[] = [];

    for (const node of <NodeId[]>nodes) {
      const nodeId = resolveNodeId(node);
      if (!nodeId) {
        throw new Error('cannot coerce ' + node + ' to a valid NodeId');
      }
      for (const attributeId of ClientSession.allAttributeIds) {
        nodesToRead.push(
          new read_service.ReadValueId({
            nodeId: nodeId,
            attributeId: attributeId,
          })
        );
      }
    }

    this.read(nodesToRead, 0, (err, dataValues /* , diagnosticInfos */) => {
      if (err || !dataValues) {
        return callback(err);
      }
      const results = this.composeResult(nodes as NodeId[], nodesToRead, dataValues);
      callback(err, isArray ? results : results[0]);
    });
  }
  readAllAttributesP(nodes: NodeId): Promise<any>;
  readAllAttributesP(nodes: NodeId[]): Promise<any[]>;
  readAllAttributesP(nodes: NodeId | NodeId[]): Promise<any | any[]> {
    return new Promise((res, rej) => {
      this.readAllAttributes(nodes as any, (err, result) => {
        if (err) {
          rej(err);
        } else {
          res(result);
        }
      });
    });
  }
  /**
   * @method read
   *
   * @example:
   *
   *  form1: reading many dataValue at once
   *
   *    ``` javascript
   *    var nodesToRead = [
   *        {
   *             nodeId:      "ns=2;s=Furnace_1.Temperature",
   *             attributeId: AttributeIds.BrowseName
   *        }
   *    ];
   *     session.read(nodesToRead,function(err,dataValues,diagnosticInfos) {
   *        if (!err) {
   *           dataValues.forEach(dataValue=>console.log(dataValue.toString()));
   *        }
   *     });
   *    ```
   *
   * form2: reading a single node
   *
   *  ``` javascript
   *    var nodeToRead = {
   *             nodeId:      "ns=2;s=Furnace_1.Temperature",
   *             attributeId: AttributeIds.BrowseName
   *    };
   *
   *    session.read(nodeToRead,function(err,dataValue,diagnosticInfos) {
   *        if (!err) {
   *           console.log(dataValue.toString());
   *        }
   *    });
   *    ```
   *
   * @async
   * * @param nodesToRead            {ReadValueId|ReadValueId[]} - an array of nodeId to read or a ReadValueId
   * @param nodesToRead.nodeId       {NodeId|string}
   * @param nodesToRead.attributeId  {AttributeIds (number)}
   * @param [maxAge]                 {Number}
   * @param callback                 {Function}                - the callback function
   * @param callback.err             {Error|null}              - the error or null if the transaction was OK}
   * @param callback.results         {DataValue|DataValue[]}
   * @param callback.diagnosticInfos {DiagnosticInfo[]}
   *
   */
  public read(
    nodesToRead: read_service.ReadValueId,
    maxAge: number,
    callback: ResponseCallback<DataValue, DiagnosticInfo>
  ): void;
  public read(
    nodesToRead: read_service.ReadValueId[],
    maxAge: number,
    callback: ResponseCallback<DataValue[], DiagnosticInfo[]>
  ): void;
  public read(
    nodesToRead: read_service.ReadValueId | read_service.ReadValueId[],
    maxAge: number,
    callback: ResponseCallback<any, any>
  ) {
    if (maxAge == null) {
      maxAge = 0;
    }

    const isArray = Array.isArray(nodesToRead);
    if (!isArray) {
      nodesToRead = <read_service.ReadValueId[]>[nodesToRead];
    }

    assert('function' === typeof callback);
    /*
            // the read method deprecation detection and warning
            if (!(getFunctionParameterNames(callback)[1] === "dataValues" || getFunctionParameterNames(callback)[1] === "dataValue")) {
                console.log("ERROR ClientSession#read  API has changed !!, please fix the client code");
                console.log("replace ..:");
                console.log("   session.read(nodesToRead,function(err,nodesToRead,results) {}");
                console.log("with .... :");
                console.log("   session.read(nodesToRead,function(err,dataValues) {}");
                console.log("please make sure to refactor your code and " +
                    "check that he second argument of your callback function is named dataValues");
                console.log("to make this exception disappear");
                throw new Error("ERROR ClientSession#read  API has changed !!, please fix the client code");
            }
        */

    // coerce nodeIds
    (<read_service.ReadValueId[]>nodesToRead).forEach(function (node) {
      node.nodeId = resolveNodeId(node.nodeId);
    });

    const request = new read_service.ReadRequest({
      nodesToRead: <read_service.ReadValueId[]>nodesToRead,
      maxAge: maxAge,
      timestampsToReturn: read_service.TimestampsToReturn.Both,
    });

    this.performMessageTransaction(request, (err, response) => {
      /* istanbul ignore next */
      if (err || !response) {
        return callback(err, response);
      }
      assert(response instanceof read_service.ReadResponse);
      return callback(
        null,
        isArray ? response.results : response.results[0],
        isArray || !response.diagnosticInfos
          ? response.diagnosticInfos
          : response.diagnosticInfos[0]
      );
    });
  }
  public readP(
    nodesToRead: read_service.ReadValueId,
    maxAge?: number
  ): Promise<{ value: DataValue; diagnosticInfo: DiagnosticInfo }>;
  public readP(
    nodesToRead: read_service.ReadValueId[],
    maxAge?: number
  ): Promise<{ value: DataValue[]; diagnosticInfo: DiagnosticInfo[] }>;
  public readP(
    nodesToRead: read_service.ReadValueId | read_service.ReadValueId[],
    maxAge?: number
  ): Promise<
    | { value: DataValue; diagnosticInfo: DiagnosticInfo }
    | { value: DataValue[]; diagnosticInfo: DiagnosticInfo[] }
  > {
    return new Promise((res, rej) => {
      this.read(nodesToRead as any, maxAge ? maxAge : 0, (err, value, diagnosticInfo) => {
        if (err) {
          rej(err);
        } else {
          res({ value: value as any, diagnosticInfo: diagnosticInfo as any });
        }
      });
    });
  }

  public emitCloseEvent(statusCode: StatusCode = StatusCodes.Good) {
    if (!this._closeEventHasBeenEmmitted) {
      debugLog('ClientSession#emitCloseEvent');
      this._closeEventHasBeenEmmitted = true;
      // `closed` and `session_closed` always agree
      this._closed = true;
      this.emit('session_closed', statusCode);
    }
  }

  protected _defaultRequest<T>(
    SomeRequest: new (options: any) => any,
    SomeResponse: new () => T,
    options: any,
    callback: ResponseCallback<T>
  ) {
    assert('function' === typeof callback);

    const request = new SomeRequest(options);

    /* istanbul ignore next */
    if (doDebug) {
      request.trace = new Error().stack;
    }

    if (this._closeEventHasBeenEmmitted) {
      debugLog('ClientSession#_defaultRequest => session has been closed !! ' + request.toString());
      window.setImmediate(function () {
        callback(new Error('ClientSession is closed !'));
      });
      return;
    }

    this.performMessageTransaction(request, (err, response) => {
      if (this._closeEventHasBeenEmmitted) {
        debugLog(
          'ClientSession#_defaultRequest ... err =',
          err ? err.message : 'null',
          response ? response.toString() : ' null'
        );
      }
      /* istanbul ignore next */
      if (err) {
        // let intercept interesting error message
        if (err.message.match(/BadSessionClosed|BadSessionIdInvalid/)) {
          // the server has ended the session (shutdown, restart, timeout, ...)
          const now = new Date();
          if (doDebug) {
            debugLog(' server ended the session: ' + err.message);
            debugLog(' request was               ', request.toString());
            debugLog(' timeout.................. ' + this._timeout);
            debugLog(
              ' lastRequestSentTime...... ' +
                new Date(this.lastRequestSentTime).toISOString() +
                (<any>now - this.lastRequestSentTime)
            );
            debugLog(
              ' lastResponseReceivedTime. ' +
                new Date(this.lastResponseReceivedTime).toISOString() +
                (<any>now - this.lastResponseReceivedTime)
            );
          }
          // the session is restored, not closed: see performMessageTransaction
        }
        return callback(err, response);
      }
      assert(response instanceof SomeResponse);
      callback(null, response);
    });
  }

  /**
   * @method createSubscription
   * @async
   *
   * @example:
   *
   *    ``` javascript
   *    session.createSubscription(request,function(err,response) {} );
   *    ```
   *
   * @param options {CreateSubscriptionRequest}
   * @param options.requestedPublishingInterval {Duration}
   * @param options.requestedLifetimeCount {Counter}
   * @param options.requestedMaxKeepAliveCount {Counter}
   * @param options.maxNotificationsPerPublish {Counter}
   * @param options.publishingEnabled {Boolean}
   * @param options.priority {Byte}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {CreateSubscriptionResponse} - the response
   */
  createSubscription(
    options: ICreateSubscriptionRequest,
    callback: (err: Error | null, response: CreateSubscriptionResponse) => void
  ) {
    assert('function' === typeof callback);

    const request = new subscription_service.CreateSubscriptionRequest(options);

    this.performMessageTransaction(request, (err, response) => {
      /* istanbul ignore next */
      if (err) {
        return callback(err, response);
      }
      assert(response instanceof subscription_service.CreateSubscriptionResponse);
      callback(null, response);
    });
  }
  createSubscriptionP(options: ICreateSubscriptionRequest): Promise<CreateSubscriptionResponse> {
    return new Promise((res, rej) => {
      this.createSubscription(options, (err, response) => {
        if (err) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }
  /**
   * @method deleteSubscriptions
   * @async
   * @example:
   *
   *     session.deleteSubscriptions(request,function(err,response) {} );
   *
   * @param options {DeleteSubscriptionsRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {DeleteSubscriptionsResponse} - the response
   */
  deleteSubscriptions(
    options: IDeleteSubscriptionsRequest,
    callback: ResponseCallback<subscription_service.DeleteSubscriptionsResponse>
  ) {
    this._defaultRequest(
      subscription_service.DeleteSubscriptionsRequest,
      subscription_service.DeleteSubscriptionsResponse,
      options,
      callback
    );
  }
  deleteSubscriptionsP(
    options: IDeleteSubscriptionsRequest
  ): Promise<subscription_service.DeleteSubscriptionsResponse> {
    return new Promise((res, rej) => {
      this.deleteSubscriptions(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   * @method transferSubscriptions
   *
   * @async
   * @param options {TransferSubscriptionsRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {TransferSubscriptionsResponse} - the response
   */
  transferSubscriptions(
    options: ITransferSubscriptionsRequest,
    callback: ResponseCallback<TransferSubscriptionsResponse>
  ) {
    this._defaultRequest(
      subscription_service.TransferSubscriptionsRequest,
      subscription_service.TransferSubscriptionsResponse,
      options,
      callback
    );
  }
  transferSubscriptionsP(
    options: ITransferSubscriptionsRequest
  ): Promise<subscription_service.TransferSubscriptionsResponse> {
    return new Promise((res, rej) => {
      this.transferSubscriptions(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method createMonitoredItems
   * @async
   * @param options  {CreateMonitoredItemsRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {CreateMonitoredItemsResponse} - the response
   */
  public createMonitoredItems(
    options: ICreateMonitoredItemsRequest,
    callback: ResponseCallback<CreateMonitoredItemsResponse>
  ) {
    this._defaultRequest(
      subscription_service.CreateMonitoredItemsRequest,
      subscription_service.CreateMonitoredItemsResponse,
      options,
      callback
    );
  }
  public createMonitoredItemsP(
    options: ICreateMonitoredItemsRequest
  ): Promise<CreateMonitoredItemsResponse> {
    return new Promise((res, rej) => {
      this.createMonitoredItems(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method modifyMonitoredItems
   * @async
   * @param options {ModifyMonitoredItemsRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {ModifyMonitoredItemsResponse} - the response
   */
  public modifyMonitoredItems(
    options: IModifyMonitoredItemsRequest,
    callback: ResponseCallback<ModifyMonitoredItemsResponse>
  ) {
    this._defaultRequest(
      subscription_service.ModifyMonitoredItemsRequest,
      subscription_service.ModifyMonitoredItemsResponse,
      options,
      callback
    );
  }
  public modifyMonitoredItemsP(
    options: IModifyMonitoredItemsRequest
  ): Promise<ModifyMonitoredItemsResponse> {
    return new Promise((res, rej) => {
      this.modifyMonitoredItems(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method modifySubscription
   * @async
   * @param options {ModifySubscriptionRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {ModifySubscriptionResponse} - the response
   */
  public modifySubscription(
    options: IModifySubscriptionRequest,
    callback: ResponseCallback<subscription_service.ModifySubscriptionResponse>
  ) {
    this._defaultRequest(
      subscription_service.ModifySubscriptionRequest,
      subscription_service.ModifySubscriptionResponse,
      options,
      callback
    );
  }
  public modifySubscriptionP(
    options: IModifySubscriptionRequest
  ): Promise<subscription_service.ModifySubscriptionResponse> {
    return new Promise((res, rej) => {
      this.modifySubscription(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  public setMonitoringMode(
    options: ISetMonitoringModeRequest,
    callback: ResponseCallback<subscription_service.SetMonitoringModeResponse>
  ) {
    this._defaultRequest(
      subscription_service.SetMonitoringModeRequest,
      subscription_service.SetMonitoringModeResponse,
      options,
      callback
    );
  }
  public setMonitoringModeP(
    options: ISetMonitoringModeRequest
  ): Promise<subscription_service.SetMonitoringModeResponse> {
    return new Promise((res, rej) => {
      this.setMonitoringMode(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method publish
   * @async
   * @param options  {PublishRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {PublishResponse} - the response
   */
  public publish(options: IPublishRequest, callback: ResponseCallback<PublishResponse>) {
    this._defaultRequest(
      subscription_service.PublishRequest,
      subscription_service.PublishResponse,
      options,
      callback
    );
  }
  public publishP(options: IPublishRequest): Promise<PublishResponse> {
    return new Promise((res, rej) => {
      this.publish(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method republish
   * @async
   * @param options  {RepublishRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   * @param callback.response {RepublishResponse} - the response
   */
  public republish(options: IRepublishRequest, callback: ResponseCallback<RepublishResponse>) {
    this._defaultRequest(
      subscription_service.RepublishRequest,
      subscription_service.RepublishResponse,
      options,
      callback
    );
  }
  public republishP(options: IRepublishRequest): Promise<RepublishResponse> {
    return new Promise((res, rej) => {
      this.republish(options, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method deleteMonitoredItems
   * @async
   * @param options  {DeleteMonitoredItemsRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   */
  public deleteMonitoredItems(
    options: IDeleteMonitoredItemsRequest,
    callback: (err: Error | null) => void
  ) {
    // Exactly one of the two branches sends the request.
    const subscription = this._findSubscription(options.subscriptionId);
    if (subscription) {
      // A ClientSubscription tracks its monitored items client-side (by client handle, with
      // their listeners). Let it own the delete - it drops the items and sends the request -
      // otherwise items deleted through the session stay reachable forever (memory leak).
      subscription.deleteMonitoredItems(
        options.monitoredItemIds ?? [],
        (err) => callback(err ?? null),
        options.requestHeader
      );
    } else {
      // no client-side state to clean up
      this._deleteMonitoredItemsOnServer(options, callback);
    }
  }

  /**
   * Returns the active subscription of this session with the given id, if any.
   */
  protected _findSubscription(subscriptionId: number | undefined): ClientSubscription | undefined {
    if (
      !this._publishEngine ||
      typeof subscriptionId !== 'number' ||
      !(subscriptionId > 0) ||
      !this._publishEngine.hasSubscription(subscriptionId)
    ) {
      return undefined;
    }
    return this._publishEngine.getSubscription(subscriptionId);
  }

  /**
   * Sends the DeleteMonitoredItems request without touching any client-side state.
   * @internal used by {@link ClientSubscription}, which owns the client-side cleanup.
   */
  public _deleteMonitoredItemsOnServer(
    options: IDeleteMonitoredItemsRequest,
    callback: (err: Error | null) => void
  ) {
    this._defaultRequest(
      subscription_service.DeleteMonitoredItemsRequest,
      subscription_service.DeleteMonitoredItemsResponse,
      options,
      callback
    );
  }
  public deleteMonitoredItemsP(options: IDeleteMonitoredItemsRequest): Promise<void> {
    return new Promise((res, rej) => {
      this.deleteMonitoredItems(options, (err) => {
        if (err) {
          rej(err);
        } else {
          res();
        }
      });
    });
  }

  /**
   *
   * @method setPublishingMode
   * @async
   * @param publishingEnabled  {Boolean}
   * @param subscriptionIds {Array<Integer>}
   * @param callback {Function}
   * @param callback.err {Error|null}   - the Error if the async method has failed
   */
  public setPublishingMode(
    publishingEnabled: boolean,
    subscriptionIds: number[] | number,
    callback: ResponseCallback<StatusCode[]>
  ) {
    assert('function' === typeof callback);
    assert(publishingEnabled === true || publishingEnabled === false);
    if (!Array.isArray(subscriptionIds)) {
      assert(typeof subscriptionIds === 'number');
      subscriptionIds = [subscriptionIds];
    }

    const options = new subscription_service.SetPublishingModeRequest({
      publishingEnabled: publishingEnabled,
      subscriptionIds: subscriptionIds,
    });

    this._defaultRequest(
      subscription_service.SetPublishingModeRequest,
      subscription_service.SetPublishingModeResponse,
      options,
      function (err, response) {
        if (err || !response) {
          return callback(err);
        }
        callback(err, response.results);
      }
    );
  }
  public setPublishingModeP(
    publishingEnabled: boolean,
    subscriptionIds: number[] | number
  ): Promise<StatusCode[]> {
    return new Promise((res, rej) => {
      this.setPublishingMode(publishingEnabled, subscriptionIds, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  /**
   *
   * @method translateBrowsePath
   * @async
   * @param browsePath {BrowsePath|Array<BrowsePath>}
   * @param callback {Function}
   * @param callback.err {Error|null}
   * @param callback.response {BrowsePathResult|Array<BrowsePathResult>}
   *
   *
   *
   */
  public translateBrowsePath(
    browsePath: translate_service.BrowsePath[],
    callback: ResponseCallback<translate_service.BrowsePathResult[]>
  ): void;
  public translateBrowsePath(
    browsePath: translate_service.BrowsePath,
    callback: ResponseCallback<translate_service.BrowsePathResult>
  ): void;
  public translateBrowsePath(
    browsePath: translate_service.BrowsePath | translate_service.BrowsePath[],
    callback: ResponseCallback<any>
  ): void {
    assert('function' === typeof callback);

    const has_single_element = !Array.isArray(browsePath);
    browsePath = has_single_element
      ? [<translate_service.BrowsePath>browsePath]
      : // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- required by build tsconfig
        <translate_service.BrowsePath[]>browsePath;

    const request = new translate_service.TranslateBrowsePathsToNodeIdsRequest({
      browsePaths: browsePath,
    });

    this.performMessageTransaction(
      request,
      (err, response?: translate_service.TranslateBrowsePathsToNodeIdsResponse) => {
        /* istanbul ignore next */
        if (err) {
          return callback(err, response);
        }

        if (
          !response ||
          !(response instanceof translate_service.TranslateBrowsePathsToNodeIdsResponse)
        ) {
          return callback(new Error('Internal Error'));
        }

        callback(null, has_single_element ? response.results[0] : response.results);
      }
    );
  }
  public translateBrowsePathP(
    browsePath: translate_service.BrowsePath[]
  ): Promise<translate_service.BrowsePathResult[]>;
  public translateBrowsePathP(
    browsePath: translate_service.BrowsePath
  ): Promise<translate_service.BrowsePathResult>;
  public translateBrowsePathP(
    browsePath: translate_service.BrowsePath | translate_service.BrowsePath[]
  ): Promise<translate_service.BrowsePathResult | translate_service.BrowsePathResult[]> {
    return new Promise((res, rej) => {
      this.translateBrowsePath(browsePath as any, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  public isChannelValid(): boolean {
    if (!this._client) {
      debugLog('Warning SessionClient is null ?');
    }
    return (
      this._client !== null &&
      this._client.secureChannel !== null &&
      this._client.secureChannel.isOpened()
    );
  }

  public performMessageTransaction<T = any>(
    request: IEncodable & { requestHeader: RequestHeader },
    callback: ResponseCallback<T>
  ) {
    assert('function' === typeof callback);

    if (!this._client) {
      // session may have been closed by user ... but is still in used !!
      return callback(
        new Error('Session has been closed and should not be used to perform a transaction anymore')
      );
    }

    if (!this.isChannelValid()) {
      // the secure channel is broken, may be the server has crashed or the network cable has been disconnected
      // for a long time
      // we may need to queue this transaction, as a secure token may be being reprocessed
      debugLog('!!! Performing transaction on invalid channel !!! ', request.constructor.name);
      return callback(new Error('Invalid Channel BadConnectionClosed'));
    }
    request.requestHeader.authenticationToken = this.authenticationToken!;

    if (this._namespaceArray) {
      // add the namespace array for resolving namespace of extension objects
      (request as any).__namespaceArray = this._namespaceArray;
    }

    this.lastRequestSentTime = Date.now();

    this._client.performMessageTransaction<OpcUaResponse>(request, (err, response) => {
      this._lastResponseReceivedTime = Date.now();

      /* istanbul ignore next */
      if (err || !response) {
        if (err) {
          this._detect_session_ended_by_server(request, err);
        }
        return callback(err, response as T);
      }

      if (
        response.responseHeader.serviceResult &&
        response.responseHeader.serviceResult.isNot(StatusCodes.Good)
      ) {
        err = new Error(
          ' ServiceResult is ' +
            response.responseHeader.serviceResult.toString() +
            ' request was ' +
            request.constructor.name
        );
        this._detect_session_ended_by_server(request, err);
      }
      callback(err, response as T);
    });
  }

  /**
   * a request failing with Bad_SessionClosed or Bad_SessionIdInvalid shows that the server has
   * ended the session (shutdown, restart, timeout, ...). The session is not closed but restored
   * (OPC UA Part 4 §6.7), keeping its publish engine and subscriptions for the restored session.
   * The session management requests are left out: they run as part of that very restoration.
   *
   * See documentation/adr/0002-server-ended-sessions-are-restored.md
   */
  protected _detect_session_ended_by_server(request: unknown, err: Error) {
    if (
      /BadSessionClosed|BadSessionIdInvalid/.test(err.message) &&
      !(request instanceof ActivateSessionRequest) &&
      !(request instanceof CreateSessionRequest) &&
      !(request instanceof CloseSessionRequest)
    ) {
      this._client?._on_session_ended_by_server(this);
    }
  }

  /**
   * evaluate the time in milliseconds that the session will live
   * on the server end from now. The remaining live time is
   * calculated based on when the last message was sent to the server
   * and the session timeout.
   * * In normal operation , when server and client communicates on a regular
   *   basis, evaluateRemainingLifetime will return a number slightly below
   *   session.timeout
   * * when the client and server cannot communicate due to a network issue
   *   (or a server crash), evaluateRemainingLifetime returns the estimated number
   *   of milliseconds before the server (if not crash) will keep  the session alive
   *   on its end to allow a automatic reconnection with session.
   * * When evaluateRemainingLifetime returns zero , this mean that
   *   the session has probably ended on the server side and will have to be recreated
   *   from scratch in case of a reconnection.
   * @return {number}
   */
  public evaluateRemainingLifetime(): number {
    const now = Date.now();
    const expiryTime = this.lastRequestSentTime + this.timeout;
    return Math.max(0, expiryTime - now);
  }

  protected _terminatePublishEngine() {
    if (this._publishEngine) {
      // the subscriptions end with their session; the server deletes or keeps them on its own
      for (const subscription of this._publishEngine.subscriptions) {
        subscription._terminateLocally();
      }
      this._publishEngine.terminate();
      this._publishEngine = undefined;
    }
  }

  /**
   * @internal
   * closes the session on the client side only, because the connection to the server is gone for
   * good: its subscriptions are terminated and `session_closed` is emitted with the given status.
   * No request is sent to the server.
   */
  public _closeLocally(statusCode: StatusCode) {
    this._terminatePublishEngine();
    this.emitCloseEvent(statusCode);
    this.dispose();
  }

  /**
   *
   * @method close
   * @async
   * @param [deleteSubscription=true] {Boolean}
   * @param callback {Function}
   */
  public close(deleteSubscription: boolean = true, callback: ErrorCallback): void {
    /*
        if (arguments.length === 1) {
            callback = deleteSubscription;
            deleteSubscription = true;
        }
        assert('function' === typeof callback);
        */

    if (!this._client) {
      debugLog('ClientSession#close : warning, client is already closed');
      return callback(); // already close ?
    }
    assert(this._client);

    this._terminatePublishEngine();
    this._client.closeSession(this, deleteSubscription, callback);
  }
  public closeP(deleteSubscription: boolean = true): Promise<void> {
    return new Promise((res, rej) => {
      this.close(deleteSubscription, (err) => {
        if (err) {
          rej(err);
        } else {
          res();
        }
      });
    });
  }
  /**
   * same as {@link closed}
   * @returns {Boolean}
   */
  public hasBeenClosed(): boolean {
    return this._closed;
  }

  /**
   *
   * @method call
   *
   * @param methodsToCall {CallMethodRequest[]} the call method request array
   * @param callback {Function}
   * @param callback.err {Error|null}
   * @param callback.response {CallMethodResult[]}
   *
   *
   * @example :
   *
   * var methodsToCall = [ {
   *     objectId: "ns=2;i=12",
   *     methodId: "ns=2;i=13",
   *     inputArguments: [
   *         new Variant({...}),
   *         new Variant({...}),
   *     ]
   * }];
   * session.call(methodsToCall,function(err,response) {
   *    if (!err) {
   *         var rep = response[0];
   *         console.log(" statusCode = ",rep.statusCode);
   *         console.log(" inputArgumentResults[0] = ",rep.inputArgumentResults[0].toString());
   *         console.log(" inputArgumentResults[1] = ",rep.inputArgumentResults[1].toString());
   *         console.log(" outputArgument[0]       = ",rep.outputArgument[0].toString()); // array of variant
   *    }
   * });
   */
  public call(
    methodsToCall: CallMethodRequest[],
    callback: (err: Error | null, response?: CallMethodResult[], diagnosticInfo?: any) => void
  ) {
    assert(Array.isArray(methodsToCall));

    // Note : The client has no explicit address space and therefore will struggle to
    //        access the method arguments signature.
    //        There are two methods that can be considered:
    //           - get the object definition by querying the server
    //           - load a fake address space to have some thing to query on our end
    // var request = self._client.factory.constructObjectId("CallRequest",{ methodsToCall: methodsToCall});
    const request = new call_service.CallRequest({ methodsToCall: methodsToCall });

    this.performMessageTransaction(request, (err, response) => {
      /* istanbul ignore next */
      if (err) {
        return callback(err);
      }

      assert(response instanceof call_service.CallResponse);
      callback(null, response.results);
    });
  }
  public callP(
    methodsToCall: CallMethodRequest[]
  ): Promise<{ result: CallMethodResult[]; diagnosticInfo?: any }> {
    return new Promise((res, rej) => {
      this.call(methodsToCall, (err, result, diagnosticInfo) => {
        if (err || !result) {
          rej(err);
        } else {
          res({ result, diagnosticInfo });
        }
      });
    });
  }

  /**
   * @method getMonitoredItems
   * @param subscriptionId {UInt32} the subscription Id to return
   * @param callback {Function}
   * @param callback.err {Error}
   * @param callback.monitoredItems the monitored Items
   * @param callback.monitoredItems the monitored Items
   */
  public getMonitoredItems(
    subscriptionId: UInt32,
    callback: {
      (err: Error, response?: CallMethodResult[], diag?: DiagnosticInfo): void;
      (
        err: null,
        response: {
          serverHandles: Uint32Array; //
          clientHandles: Uint32Array;
        },
        diag: DiagnosticInfo[]
      ): void;
    }
  ) {
    // <UAObject NodeId="i=2253"  BrowseName="Server">
    // <UAMethod NodeId="i=11492" BrowseName="GetMonitoredItems" ParentNodeId="i=2253" MethodDeclarationId="i=11489">
    // <UAMethod NodeId="i=11489" BrowseName="GetMonitoredItems" ParentNodeId="i=2004">
    const self = this;
    const methodsToCall = new CallMethodRequest({
      objectId: coerceNodeId('ns=0;i=2253'), // ObjectId.Server
      methodId: coerceNodeId('ns=0;i=11492'), // MethodIds.Server_GetMonitoredItems;
      inputArguments: [
        // BaseDataType
        new Variant({ dataType: DataType.UInt32, value: subscriptionId }),
      ],
    });

    self.call([methodsToCall], (err, result, diagnosticInfo) => {
      /* istanbul ignore next */
      if (err) {
        return callback(err);
      }

      if (!result) {
        return callback(new Error('internal error'));
      }

      const res = result[0];
      diagnosticInfo = diagnosticInfo ? diagnosticInfo[0] : null;
      // xx console.log(" xxxxxxxxxxxxxxxxxx RRR err",err);
      // xx console.log(" xxxxxxxxxxxxxxxxxx RRR result ".red.bold,result.toString());
      // xx console.log(" xxxxxxxxxxxxxxxxxx RRR err",diagnosticInfo);
      if (res.statusCode && res.statusCode.isNot(StatusCodes.Good)) {
        callback(new Error(res.statusCode.toString()), result, diagnosticInfo);
      } else {
        assert(res.outputArguments.length === 2);
        const data = {
          serverHandles: res.outputArguments[0].value, //
          clientHandles: res.outputArguments[1].value,
        };

        // Note some server might return null array
        // let make sure we have Uint32Array and not a null pointer
        data.serverHandles = data.serverHandles || ClientSession.emptyUint32Array;
        data.clientHandles = data.clientHandles || ClientSession.emptyUint32Array;

        assert(data.serverHandles instanceof Uint32Array);
        assert(data.clientHandles instanceof Uint32Array);
        callback(null, data, diagnosticInfo);
      }
    });
  }

  /**
   * extract the argument definition of a method
   * @method getArgumentDefinition
   * @param methodId {NodeId}
   * @param callback  {Function}
   * @param {Error|null} callback.err
   * @param {Argument<>} callback.inputArguments
   * @param {Argument<>} callback.outputArguments
   */
  public getArgumentDefinition(
    methodId: NodeId,
    callback: (err: Error | null, inputArguments?: Argument[], outputarguments?: Argument[]) => void
  ) {
    assert('function' === typeof callback);
    assert(methodId instanceof NodeId);

    const browseDescription: IBrowseDescription = {
      nodeId: methodId,
      referenceTypeId: resolveNodeId('HasProperty'),
      browseDirection: BrowseDirection.Forward,
      nodeClassMask: NodeClass.Variable,
      includeSubtypes: true,
      resultMask: browse_service.BrowseResultMask.BrowseName,
    };

    // Xx console.log("xxxx browseDescription", util.inspect(browseDescription, {colors: true, depth: 10}));
    this.browse(browseDescription, (err, browseResult) => {
      /* istanbul ignore next */
      if (err || !browseResult) {
        return callback(err);
      }
      browseResult[0].references = browseResult[0].references || [];

      // xx console.log("xxxx results", util.inspect(results, {colors: true, depth: 10}));
      let inputArgumentRef = browseResult[0].references.filter(function (r) {
        return r.browseName.name === 'InputArguments';
      });

      // note : InputArguments property is optional thus may be missing
      inputArgumentRef = inputArgumentRef.length === 1 ? <any>inputArgumentRef[0] : null;

      let outputArgumentRef = browseResult[0].references.filter(function (r) {
        return r.browseName.name === 'OutputArguments';
      });

      // note : OutputArguments property is optional thus may be missing
      outputArgumentRef = outputArgumentRef.length === 1 ? <any>outputArgumentRef[0] : null;

      // xx console.log("xxxx argument", util.inspect(argument, {colors: true, depth: 10}));
      // xx console.log("xxxx argument nodeId", argument.nodeId.toString());

      let inputArguments: Argument[] = [],
        outputArguments: Argument[] = [];

      const nodesToRead = [];
      const actions: ((result: DataValue) => void)[] = [];

      if (inputArgumentRef) {
        nodesToRead.push(
          new read_service.ReadValueId({
            nodeId: (<ReferenceDescription>(<any>inputArgumentRef)).nodeId,
            attributeId: read_service.AttributeIds.Value,
          })
        );
        actions.push(function (result: DataValue) {
          inputArguments = result.value?.value;
        });
      }
      if (outputArgumentRef) {
        nodesToRead.push(
          new read_service.ReadValueId({
            nodeId: (<ReferenceDescription>(<any>outputArgumentRef)).nodeId,
            attributeId: read_service.AttributeIds.Value,
          })
        );
        actions.push(function (result) {
          outputArguments = result.value?.value;
        });
      }

      if (nodesToRead.length === 0) {
        return callback(null, inputArguments, outputArguments);
      }
      // now read the variable
      this.read(nodesToRead, 0, (error, dataValues) => {
        /* istanbul ignore next */
        if (error || !dataValues) {
          return callback(error);
        }

        dataValues.forEach(function (dataValue, index) {
          actions[index].call(null, dataValue);
        });

        // xx console.log("xxxx result", util.inspect(result, {colors: true, depth: 10}));
        callback(null, inputArguments, outputArguments);
      });
    });
  }

  public registerNodes(nodesToRegister: NodeId[] | string[], callback: ResponseCallback<NodeId[]>) {
    assert(Array.isArray(nodesToRegister));

    const request = new RegisterNodesRequest({
      nodesToRegister: (<any>nodesToRegister).map(resolveNodeId),
    });

    this.performMessageTransaction(request, (err, response?: RegisterNodesResponse) => {
      /* istanbul ignore next */
      if (err || !response) {
        return callback(err);
      }
      assert(response instanceof RegisterNodesResponse);
      callback(null, response.registeredNodeIds);
    });
  }
  public registerNodesP(nodesToRegister: NodeId[] | string[]): Promise<NodeId[]> {
    return new Promise((res, rej) => {
      this.registerNodes(nodesToRegister, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  public unregisterNodes(nodesToUnregister: NodeId[] | string[], callback: ErrorCallback) {
    assert(Array.isArray(nodesToUnregister));

    const request = new UnregisterNodesRequest({
      nodesToUnregister: (<any>nodesToUnregister).map(resolveNodeId),
    });

    this.performMessageTransaction(request, function (err, response?: UnregisterNodesResponse) {
      /* istanbul ignore next */
      if (err || !response) {
        return callback(err);
      }
      assert(response instanceof UnregisterNodesResponse);
      callback(null);
    });
  }
  public unregisterNodesP(nodesToRegister: NodeId[] | string[]): Promise<void> {
    return new Promise((res, rej) => {
      this.unregisterNodes(nodesToRegister, (err) => {
        if (err) {
          rej(err);
        } else {
          res();
        }
      });
    });
  }

  /**
   * @method queryFirst
   * @param queryFirstRequest {queryFirstRequest}
   * @param callback {Function}
   * @param callback.err {Error|null}
   * @param callback.response {queryFirstResponse}
   *
   */
  public queryFirst(
    queryFirstRequest: query_service.IQueryFirstRequest,
    callback: ResponseCallback<query_service.QueryFirstResponse>
  ) {
    assert('function' === typeof callback);

    const request = new query_service.QueryFirstRequest(queryFirstRequest);

    this.performMessageTransaction(request, (err, response?: query_service.QueryFirstResponse) => {
      /* istanbul ignore next */
      if (err || !response) {
        return callback(err);
      }
      assert(response instanceof query_service.QueryFirstResponse);
      callback(null, response);
    });
  }
  public queryFirstP(
    queryFirstRequest: query_service.IQueryFirstRequest
  ): Promise<query_service.QueryFirstResponse> {
    return new Promise((res, rej) => {
      this.queryFirst(queryFirstRequest, (err, response) => {
        if (err || !response) {
          rej(err);
        } else {
          res(response);
        }
      });
    });
  }

  public startKeepAliveManager() {
    assert(!this._keepAliveManager, 'keepAliveManger already started');
    this._keepAliveManager = new ClientSessionKeepAliveManager(this);

    this._keepAliveManager.on('failure', () => {
      this.stopKeepAliveManager();
      /**
       * raised when a keep-alive request has failed on the session, may be the session has timeout
       * unexpectidaly on the server side, may be the connection is broken.
       * @event keepalive_failure
       */
      this.emit('keepalive_failure');
    });
    this._keepAliveManager.on('keepalive', (state) => {
      /**
       * @event keepalive
       */
      this.emit('keepalive', state);
    });
    this._keepAliveManager.start();
  }

  public stopKeepAliveManager() {
    if (this._keepAliveManager) {
      this._keepAliveManager.stop();
      this._keepAliveManager = undefined;
    }
  }

  public dispose() {
    assert(this._closeEventHasBeenEmmitted);
    this._terminatePublishEngine();
    this.stopKeepAliveManager();
    this.removeAllListeners();
  }

  public toString(): string {
    const now = Date.now();
    let str = '';
    str += '\n name..................... ' + this.name;
    str += '\n sessionId................ ' + this.sessionId.toString();
    str += '\n authenticationToken...... ' + this.authenticationToken?.toString();
    str += '\n timeout.................. ' + this.timeout + 'ms';
    str += '\n serverNonce.............. ' + (this.serverNonce ? this.serverNonce.toHex() : '');
    str +=
      '\n serverCertificate........ ' +
      (this.serverCertificate ? this.serverCertificate.toBase64() : '');
    str += '\n serverSignature.......... ' + this.serverSignature;
    str +=
      '\n lastRequestSentTime...... ' +
      new Date(this.lastRequestSentTime).toISOString() +
      (now - this.lastRequestSentTime);
    str +=
      '\n lastResponseReceivedTime. ' +
      new Date(this.lastResponseReceivedTime).toISOString() +
      (now - this.lastResponseReceivedTime);

    return str;
  }

  /**
   * retrieve the built-in DataType of a Variable, from its DataType attribute
   * useful to determine which DataType to use when constructing a Variant
   * @param nodeId {NodeId} the node id of the variable to query
   * @param callback {Function} the callback function
   * @param callback.err
   * @param callback.result {DataType}
   * @async
   *
   *
   * @example
   *     var session = ...; // ClientSession
   *     var nodeId = opcua.VariableIds.Server_ServerStatus_CurrentTime;
   *     session.getBuildInDataType(nodeId,function(err,dataType) {
   *        assert(dataType === opcua.DataType.DateTime);
   *     });
   *     // or
   *     nodeId = opcua.coerceNodeId("ns=2;s=Scalar_Static_ImagePNG");
   *     session.getBuildInDataType(nodeId,function(err,dataType) {
   *        assert(dataType === opcua.DataType.ByteString);
   *     });
   *
   */
  public getBuiltInDataType(
    nodeId: NodeId,
    callback: (err: Error | null, result?: DataType) => void
  ) {
    const session = this;
    const nodes_to_read = [
      new read_service.ReadValueId({
        nodeId: nodeId,
        attributeId: AttributeIds.DataType,
      }),
    ];
    session.read(nodes_to_read, 0, (err, dataValues?: DataValue[]) => {
      if (err || !dataValues) {
        return callback(err);
      }
      if (!dataValues) {
        return callback(new Error('Internal Error'));
      }

      const dataValue = dataValues[0];
      if (dataValue.statusCode && dataValue.statusCode.isNot(StatusCodes.Good)) {
        return callback(
          new Error('cannot read DataType Attribute ' + dataValue.statusCode.toString())
        );
      }
      const dataTypeId: NodeId = dataValue.value?.value;
      assert(dataTypeId instanceof NodeId);
      findBasicDataType(session, dataTypeId, callback);
    });
  }
  public getBuiltInDataTypeP(nodeId: NodeId): Promise<DataType> {
    return new Promise((res, rej) => {
      this.getBuiltInDataType(nodeId, (err, dataType) => {
        if (err || !dataType) {
          rej(err);
        } else {
          res(dataType);
        }
      });
    });
  }

  public resumePublishEngine() {
    assert(this._publishEngine);
    if (this._publishEngine && this._publishEngine.subscriptionCount > 0) {
      this._publishEngine.replenish_publish_request_queue();
    }
  }

  /**
   *
   * @param callback                [Function}
   * @param callback.err            {null|Error}
   * @param callback.namespaceArray {Array<String>}
   */
  public readNamespaceArray(callback: ResponseCallback<string[]>) {
    this.read(
      new read_service.ReadValueId({
        nodeId: new NodeId(NodeIdType.Numeric, /* VariableIds.Server_NamespaceArray*/ 2255, 0),
        // resolveNodeId('Server_NamespaceArray'),
        attributeId: AttributeIds.Value,
      }),
      0,
      (err, dataValue?: DataValue) => {
        if (err || !dataValue) {
          return callback(err);
        }

        if (!dataValue) {
          return callback(new Error('Internal Error'));
        }

        if (dataValue.statusCode && dataValue.statusCode !== StatusCodes.Good) {
          return callback(new Error('readNamespaceArray : ' + dataValue.statusCode.toString()));
        }
        assert(dataValue.value?.value instanceof Array);
        this._namespaceArray = dataValue.value?.value; // keep a cache
        callback(null, this._namespaceArray);
      }
    );
  }
  public readNamespaceArrayP(): Promise<string[]> {
    return new Promise((res, rej) => {
      this.readNamespaceArray((err, nsarray) => {
        if (err || !nsarray) {
          rej(err);
        } else {
          res(nsarray);
        }
      });
    });
  }

  public getNamespaceIndex(namespaceUri: string) {
    assert(this._namespaceArray, 'please make sure that readNamespaceArray has been called');
    return this._namespaceArray?.indexOf(namespaceUri);
  }

  /**
   * returns the namespace index or undefined if not present
   * throws an error if
   * @param index  default: 0
   */
  public getNamespaceUri(index: number = 0) {
    assert(this._namespaceArray, 'please make sure that readNamespaceArray has been called');
    return this._namespaceArray?.[index];
  }
}
