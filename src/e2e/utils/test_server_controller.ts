import { coerceNodeId, NodeId } from '../../nodeid/nodeid';
import {
  NodeIdType,
  MessageSecurityMode,
  ICreateSubscriptionRequest,
  CallMethodRequest,
  CallMethodResult,
  LocalizedText,
} from '../../generated';

import { ConnectionStrategy, SecurityPolicy } from '../../secure-channel';
import { OPCUAClient } from '../../client/opcua_client';
import { ClientSession } from '../../client/client_session';
import { DataType, Variant, VariantArrayType } from '../../variant';
import { ClientSubscription, StatusCodes } from '../../';
import { OPCUAClientOptions } from '../../common/client_options';

export const OPCUA_CONTROL_SERVER_URI = 'ws://127.0.0.1:4444';
export const OPCUA_TEST_SERVER_URI = 'ws://127.0.0.1:4445';

const DEFAULT_CLIENT_CONNECTION_STRATEGY: ConnectionStrategy = {
  maxRetry: 0,
  initialDelay: 1000,
  maxDelay: 10000,
  randomisationFactor: 0.1,
};

export const DEFAULT_CLIENT_OPTIONS: OPCUAClientOptions = {
  securityMode: MessageSecurityMode.None,
  securityPolicy: SecurityPolicy.None,
  applicationName: 'testapp',
  clientName: 'testclient',
  endpoint_must_exist: false, // <-- necessary for the websocket proxying to work
  connectionStrategy: DEFAULT_CLIENT_CONNECTION_STRATEGY,
  keepSessionAlive: true,
  requestedSessionTimeout: 1000000,
  keepPendingSessionsOnDisconnect: false,
};

const isE2EDebugEnabled = () => {
  const processLike = (globalThis as any).process;
  return processLike?.env?.WSOPCUA_E2E_DEBUG === '1';
};

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const DEFAULT_SUBSCRIPTION_REQ_OPTIONS: ICreateSubscriptionRequest = {
  requestedPublishingInterval: 100,
  requestedLifetimeCount: 100,
  requestedMaxKeepAliveCount: 100,
  maxNotificationsPerPublish: 10000,
  publishingEnabled: true,
  priority: 10,
};

export interface E2ESetup {
  client: OPCUAClient;
  session: ClientSession;
}

export interface E2ETestController {
  testClient: OPCUAClient;
  testSession?: ClientSession;
  startTestServer(namespaces?: string[]): Promise<E2ESetup>;
  stopTestServer(): Promise<{
    result: CallMethodResult[];
    diagnosticInfo?: any;
  }>;
  restartTestServer(namespaces?: string[]): Promise<E2ESetup>;
  /**
   * stops the test server and starts a new instance after `downtimeMs`, without touching any
   * client: their connections break as they would on a real server restart
   */
  simulateServerRestart(downtimeMs: number): Promise<void>;
  addObject(options: {
    nodeId: string | NodeId | number;
    browseName: string;
    parent: string | NodeId | number;
  }): Promise<NodeId>;
  addVariable(options: {
    nodeId: string | NodeId | number;
    browseName: string;
    parent: string | NodeId | number;
    value: Variant;
    displayName?: LocalizedText | LocalizedText[];
  }): Promise<NodeId>;
  addComplianceTestNamespace(): Promise<number>;

  /**
   * creates a subscription with sane default test settings
   * also wait for
   */
  createSubscription(options?: ICreateSubscriptionRequest): Promise<ClientSubscription>;
}

export class E2ETestControllerImpl implements E2ETestController {
  public static readonly controllerNodeId = new NodeId(NodeIdType.String, 'Controller', 1);
  public static readonly startTestServerNodeId = new NodeId(
    NodeIdType.String,
    'Controller.startTestServer',
    1
  );
  public static readonly stopTestServerNodeId = new NodeId(
    NodeIdType.String,
    'Controller.stopTestServer',
    1
  );

  public static readonly nodeManagerNodeId = new NodeId(NodeIdType.String, 'NodeManager', 1);
  public static readonly addVariableNodeId = new NodeId(
    NodeIdType.String,
    'NodeManager.addVariable',
    1
  );
  public static readonly addObjectNodeId = new NodeId(
    NodeIdType.String,
    'NodeManager.addObject',
    1
  );

  public static readonly addComplianceTestNamespace = new NodeId(
    NodeIdType.String,
    'NodeManager.addComplianceTestNamespace',
    1
  );

  private controlClient: OPCUAClient;
  private controlSession$: Promise<ClientSession>;
  public testClient: OPCUAClient;
  public testSession?: ClientSession;

  constructor() {
    this.controlClient = this.createClient();
    this.testClient = this.createClient();
    this.controlSession$ = this.initControlConnection();
  }

  private initControlConnection() {
    return this.createSession(this.controlClient, OPCUA_CONTROL_SERVER_URI);
  }

  private createClient() {
    return new OPCUAClient(DEFAULT_CLIENT_OPTIONS);
  }

  private async createSession(client: OPCUAClient, url: string) {
    await client.connectP(url);
    if (isE2EDebugEnabled()) {
      // eslint-disable-next-line no-console
      console.info('connected to ', url);
    }

    if (typeof window !== 'undefined') {
      window.onbeforeunload = () => client.disconnectP();
    }

    let session: ClientSession;
    try {
      session = await client.createSessionP(null);
    } catch (err) {
      console.error('failed loading session', err);
      throw err;
    }
    if (isE2EDebugEnabled()) {
      // eslint-disable-next-line no-console
      console.info(url, ': created session ', session.sessionId);
    }
    return session;
  }

  /**
   * @async
   */
  public async startTestServer(namespaces?: string[]) {
    try {
      await this.stopTestServer();
    } catch (err) {
      if (isE2EDebugEnabled()) {
        console.warn('cleanup before startTestServer failed', err);
      }
    }

    const session = await this.controlSession$;

    const inputArguments = [
      new Variant({
        arrayType: VariantArrayType.Array,
        dataType: DataType.String,
        value: namespaces ?? [],
      }),
    ];

    const response = await session.callP([
      new CallMethodRequest({
        objectId: E2ETestControllerImpl.controllerNodeId,
        methodId: E2ETestControllerImpl.startTestServerNodeId,
        inputArguments,
      }),
    ]);

    if (response.result[0].statusCode !== StatusCodes.Good) {
      throw new Error('Error starting the test server' + response.result[0].toJSON());
    } else if (isE2EDebugEnabled()) {
      console.log('test server started succesfully');
    }

    this.testSession = await this.createSession(this.testClient, OPCUA_TEST_SERVER_URI);
    return { session: this.testSession, client: this.testClient };
  }

  public async stopTestServer() {
    const controlSession = await this.controlSession$;

    const withTimeout = async <T>(label: string, action: () => Promise<T>, timeoutMs = 10000) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const actionPromise = action();
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      });

      try {
        return await Promise.race([actionPromise, timeoutPromise]);
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      }
    };

    const shouldLogLifecycleWarning = (err: unknown) => {
      const message = String((err as Error | undefined)?.message || err || '');
      return !/timed out after \d+ms|Already Closed|already closed/i.test(message);
    };

    try {
      if (this.testSession) {
        await withTimeout('close session', () => this.testSession!.closeP(), 10000);
      }
    } catch (err) {
      if (shouldLogLifecycleWarning(err)) {
        console.warn('failed to close test session', err);
      }
    }

    try {
      await withTimeout('disconnect client', () => this.testClient.disconnectP(), 12000);
    } catch (err) {
      if (shouldLogLifecycleWarning(err)) {
        console.warn('failed to disconnect test client', err);
      }
    }

    this.testClient = this.createClient();
    this.testSession = undefined;

    try {
      return await withTimeout('stop test server', () =>
        controlSession.callP([
          new CallMethodRequest({
            objectId: E2ETestControllerImpl.controllerNodeId,
            methodId: E2ETestControllerImpl.stopTestServerNodeId,
          }),
        ])
      );
    } catch (err) {
      console.warn('failed to stop test server through control channel', err);
      return { result: [] as any[] };
    }
  }

  public async simulateServerRestart(downtimeMs: number) {
    const controlSession = await this.controlSession$;
    const call = (methodId: NodeId, inputArguments: Variant[] = []) =>
      controlSession.callP([
        new CallMethodRequest({
          objectId: E2ETestControllerImpl.controllerNodeId,
          methodId,
          inputArguments,
        }),
      ]);

    await call(E2ETestControllerImpl.stopTestServerNodeId);
    await delay(downtimeMs);
    const response = await call(E2ETestControllerImpl.startTestServerNodeId, [
      new Variant({
        arrayType: VariantArrayType.Array,
        dataType: DataType.String,
        value: [],
      }),
    ]);
    if (response.result[0].statusCode !== StatusCodes.Good) {
      throw new Error('Error restarting the test server' + response.result[0].toJSON());
    }
  }

  public async restartTestServer(namespaces?: string[]) {
    await this.stopTestServer();
    return this.startTestServer(namespaces);
  }

  public async addObject(options: {
    nodeId: string | NodeId | number;
    browseName: string;
    parent: string | NodeId | number;
  }) {
    const session = await this.controlSession$;
    const nodeId = coerceNodeId(options.nodeId);
    const inputArguments = [
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.NodeId,
        value: nodeId,
      }),
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.String,
        value: options.browseName,
      }),
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.NodeId,
        value: coerceNodeId(options.parent),
      }),
    ];

    const response = await session.callP([
      new CallMethodRequest({
        objectId: E2ETestControllerImpl.nodeManagerNodeId,
        methodId: E2ETestControllerImpl.addObjectNodeId,
        inputArguments,
      }),
    ]);

    if (response.result[0].statusCode !== StatusCodes.Good) {
      throw new Error('Error adding an object ' + response.result[0].toJSON());
    }

    return nodeId;
  }

  public async addVariable(options: {
    nodeId: string | NodeId | number;
    browseName: string;
    parent: string | NodeId | number;
    value: Variant;
    displayName?: LocalizedText | LocalizedText[];
  }) {
    const session = await this.controlSession$;
    const nodeId = coerceNodeId(options.nodeId);
    const inputArguments = [
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.NodeId,
        value: nodeId,
      }),
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.String,
        value: options.browseName,
      }),
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.NodeId,
        value: coerceNodeId(options.parent),
      }),
      new Variant({
        arrayType: VariantArrayType.Scalar,
        dataType: DataType.Variant,
        value: options.value,
      }),
    ];

    if (options.displayName) {
      inputArguments.push(
        new Variant({
          arrayType: Array.isArray(options.displayName)
            ? VariantArrayType.Array
            : VariantArrayType.Scalar,
          dataType: DataType.LocalizedText,
          value: options.displayName,
        })
      );
    } else {
      inputArguments.push(
        new Variant({
          arrayType: VariantArrayType.Array,
          dataType: DataType.LocalizedText,
          value: [],
        })
      );
    }

    const response = await session.callP([
      new CallMethodRequest({
        objectId: E2ETestControllerImpl.nodeManagerNodeId,
        methodId: E2ETestControllerImpl.addVariableNodeId,
        inputArguments,
      }),
    ]);

    if (response.result[0].statusCode !== StatusCodes.Good) {
      throw new Error('Error adding a variable ' + JSON.stringify(response.result[0].toJSON()));
    }

    return nodeId;
  }

  /**
   * returns the create namespace index
   */
  public async addComplianceTestNamespace(): Promise<number> {
    const session = await this.controlSession$;

    const response = await session.callP([
      new CallMethodRequest({
        objectId: E2ETestControllerImpl.nodeManagerNodeId,
        methodId: E2ETestControllerImpl.addComplianceTestNamespace,
      }),
    ]);

    if (response.result[0].statusCode !== StatusCodes.Good) {
      throw new Error('Error adding compliance test namespace ' + response.result[0].toJSON());
    }

    const namespace = response.result[0].outputArguments[0].value;

    // The conformance address space is built on the control side while the test
    // session connects independently. The shared test server is torn down and
    // rebuilt between test files, so under load the start/stop handover can race
    // and the conformance nodes may not be resolvable on the test session for a
    // brief moment. Poll a well-known conformance node until it resolves so
    // callers get a populated namespace (or a clear error) instead of an
    // intermittent BadNodeIdUnknown from later requests.
    await this.waitForComplianceNamespace(namespace);

    return namespace;
  }

  private async waitForComplianceNamespace(
    namespace: number,
    attempts = 15,
    delayMs = 200
  ): Promise<void> {
    const probeNodeId = coerceNodeId('s=ObjectWithMethods', namespace);
    let lastStatus: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (this.testSession) {
        try {
          const { results } = await this.testSession.browseP(probeNodeId);
          lastStatus = results?.[0]?.statusCode;
          if (lastStatus === StatusCodes.Good) {
            return;
          }
        } catch (err) {
          lastStatus = err;
          if (isE2EDebugEnabled()) {
            console.warn('compliance namespace probe failed', err);
          }
        }
      }
      await delay(delayMs);
    }
    throw new Error(
      `compliance test namespace ${namespace} did not become resolvable (last status: ${String(
        lastStatus
      )})`
    );
  }

  /**
   * creates a subscription with sane default test settings
   */
  public async createSubscription(
    options?: ICreateSubscriptionRequest
  ): Promise<ClientSubscription> {
    if (!this.testSession) {
      throw new Error('missing test session');
    }

    return ClientSubscription.createP(
      this.testSession,
      options || {
        requestedPublishingInterval: 100,
        requestedLifetimeCount: 6000,
        requestedMaxKeepAliveCount: 100,
        maxNotificationsPerPublish: 4,
        publishingEnabled: true,
        priority: 6,
      }
    );
  }
}

const e2eTestController = new E2ETestControllerImpl();

export function getE2ETestController(): E2ETestController {
  return e2eTestController;
}
