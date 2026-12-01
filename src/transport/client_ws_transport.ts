'use strict';
/**
 * @module opcua.transport
 */

// system requires
import { assert } from '../assert';

// opcua requires
import { DataStream } from '../basic-types/DataStream';

// this modules
import { WSTransport, getFakeTransport } from './ws_transport';

import { packTcpMessage, parseEndpointUrl } from './tools';

import { HelloMessage } from './HelloMessage';
import { TCPErrorMessage } from './TCPErrorMessage';
import { AcknowledgeMessage } from './AcknowledgeMessage';

import { debugLog } from '../common/debug';
import { readMessageHeader } from '../chunkmanager';

import { decodeMessage } from './tools';
import { ErrorCallback } from '../client/client_base';

function createClientSocket(
  endpointUrl: string,
  protocol: 'opcua+uacp' | 'opcua+uajson'
): WebSocket {
  // create a socket based on Url
  const ep = parseEndpointUrl(endpointUrl);
  const port = ep.port;
  const hostname = ep.hostname;
  switch (ep.protocol) {
    case 'websocket':
    case 'opc.tcp':
    case 'ws':
    case 'wss':
      // TODO: that's it --> implement me
      const websocket = new WebSocket(endpointUrl, protocol);
      websocket.binaryType = 'arraybuffer';
      return websocket;
      break;
    case 'fake':
      const fakeSocket = getFakeTransport();
      assert(ep.protocol === 'fake', ' Unsupported transport protocol');
      setTimeout(function () {
        fakeSocket.emit('connect');
      }, 0);
      return <WebSocket>fakeSocket;
    case 'http':
    case 'https':

    // var socket = net.connect({host: hostname, port: port});
    // socket.setNoDelay(true);

    //  return socket;
    default:
      throw new Error('this transport protocol is currently not supported :' + ep.protocol);
  }
}

/**
 * a ClientTCP_transport connects to a remote server socket and
 * initiates a communication with a HEL/ACK transaction.
 * It negociates the communication parameters with the other end.
 *
 * @class ClientWSTransport
 * @extends WSTransport
 *
 *
 *
 * @example
 *
 *    ```javascript
 *    var transport = ClientWSTransport(url);
 *
 *    transport.timeout = 1000;
 *
 *    transport.connect(function(err)) {
 *         if (err) {
 *            // cannot connect
 *         } else {
 *            // connected
 *
 *         }
 *    });
 *    ....
 *
 *    transport.write(message_chunk,'F');
 *
 *    ....
 *
 *    transport.on("message",function(message_chunk) {
 *        // do something with message from server...
 *    });
 *
 *
 *    ```
 *
 *
 */
export class ClientWSTransport extends WSTransport {
  numberOfRetry = 0;
  _connected: boolean;
  serverUri = '';
  endpointUrl = '';
  _parameters: any;
  private _pending_connect?: ErrorCallback;
  /** limits how long connect() waits for the socket to open */
  private _connectTimerId: number | null = null;

  get protocolVersion() {
    return this._protocolVersion;
  }

  set protocolVersion(v: number) {
    this._protocolVersion = v;
  }

  get connected() {
    return this._connected;
  }

  get parameters() {
    return this._parameters;
  }

  constructor(public readonly encoding: 'opcua+uacp' | 'opcua+uajson') {
    super();

    this._connected = false;
  }

  public on_socket_ended(err: Error) {
    if (this._connected) {
      super.on_socket_ended(err);
    }
  }

  /**
   * @method connect
   * @async
   * @param endpointUrl {String}
   * @param callback {ErrorCallback} the callback function
   * @param [options={}]
   */
  public connect(
    endpointUrl: string,
    callback: ErrorCallback,
    options?: { protocolVersion?: number }
  ) {
    assert('function' === typeof callback);

    if (this._connected && this._socket) {
      // its socket is replaced below without a close event: its listeners never hear of it
      console.warn('ClientWSTransport: connect() called on a connected transport ' + this.name);
    }

    // the backoff retry reuses this transport: a previous attempt must not leak into this one
    this._disconnecting = false;
    this._onSocketClosedHasBeenCalled = false;
    this._onSocketEndedHasBeenCalled = false;
    this._connected = false;
    this._parameters = undefined;

    options = options || {};

    this._protocolVersion =
      options.protocolVersion !== undefined ? options.protocolVersion : this._protocolVersion;
    assert(Number.isFinite(this._protocolVersion));

    const ep = parseEndpointUrl(endpointUrl);

    const hostname = window.location.hostname; // require("os").hostname();
    this.endpointUrl = endpointUrl;

    this.serverUri = 'urn:' + hostname + ':Sample';

    debugLog('endpointUrl =', endpointUrl, 'ep', ep);

    const previousSocket = this._socket;
    if (previousSocket) {
      // detach first: a late close of the previous attempt's socket must not tear down this attempt
      this.dispose();
      previousSocket.close(1000);
    }

    try {
      this._socket = createClientSocket(endpointUrl, this.encoding);
    } catch (err) {
      return callback(err as Error);
    }
    //    this._socket.name = "CLIENT";
    this._install_socket(this._socket);

    // until the socket opens, a close or disconnect fails the connect via _fail_pending_callbacks()
    this._pending_connect = callback;

    // a browser may wait a long time before it gives up on a socket that does not open; bound
    // the attempt by the transport timeout so the caller (e.g. the reconnect backoff) can retry
    const connectTimeout = this.timeout;
    this._connectTimerId = window.setTimeout(() => {
      this._connectTimerId = null;
      this._on_connect_timeout(endpointUrl, connectTimeout);
    }, connectTimeout);

    this._socket.onopen = () => {
      this._clear_connect_timer();
      this._pending_connect = undefined;

      // HEL ACK transaction is used to determine the maximum size of the message chunk
      // this is only necessary for 'opcua+uacp' binary protocol not for 'opcua+uajson'
      // https://reference.opcfoundation.org/v104/Core/docs/Part6/7.5.2/
      if (this.encoding === 'opcua+uajson') {
        // install error handler to detect connection break
        this.on('socket_error', this._on_socket_error_after_connection);
        this._connected = true;
        this.emit('connect');
        callback();
        return;
      }

      this._perform_HEL_ACK_transaction((err) => {
        if (!err) {
          // install error handler to detect connection break
          this.on('socket_error', this._on_socket_error_after_connection);

          this._connected = true;
          /**
           * notify the observers that the transport is connected (the socket is connected and the the HEL/ACK
           * transaction has been done)
           * @event connect
           *
           */
          this.emit('connect');
        } else {
          debugLog('_perform_HEL_ACK_transaction has failed with err=', err.message);
        }
        callback(err);
      });
    };
  }

  protected _handle_ACK_response(message_chunk: DataView | ArrayBuffer, callback: ErrorCallback) {
    const _stream = new DataStream(message_chunk);
    const messageHeader = readMessageHeader(_stream);

    if (messageHeader.isFinal !== 'F') {
      const err = new Error(' invalid ACK message');
      callback(err);
      return;
    }

    let responseClass;
    let response;

    if (messageHeader.msgType === 'ERR') {
      responseClass = TCPErrorMessage;
      _stream.rewind();
      response = decodeMessage(_stream, responseClass);

      const err = new Error(
        'ACK: ERR received ' + response.statusCode.toString() + ' : ' + response.reason
      );
      (<any>err).statusCode = response.statusCode;
      callback(err);
    } else {
      responseClass = AcknowledgeMessage;
      _stream.rewind();
      response = decodeMessage(_stream, responseClass);
      this._parameters = response;
      callback(null);
    }
  }

  protected _send_HELLO_request() {
    assert(this._socket);
    assert(Number.isFinite(this._protocolVersion));
    assert(this.endpointUrl.length > 0, ' expecting a valid endpoint url');

    // Write a message to the socket as soon as the client is connected,
    // the server will receive it as message from the client
    const request = new HelloMessage({
      protocolVersion: this._protocolVersion,
      receiveBufferSize: 1024 * 64 * 10,
      sendBufferSize: 1024 * 64 * 10, // 8192 min,
      maxMessageSize: 0, // 0 - no limits
      maxChunkCount: 0, // 0 - no limits
      endpointUrl: this.endpointUrl,
    });

    const messageChunk = packTcpMessage('HEL', request);
    this._write_chunk(messageChunk);
  }

  protected _perform_HEL_ACK_transaction(callback: ErrorCallback) {
    assert(this._socket);
    assert('function' === typeof callback);

    let counter = 0;

    this._install_one_time_message_receiver((err, data) => {
      assert(counter === 0);
      counter += 1;

      if (err || !data) {
        this._close_after_failed_HEL_ACK();
        callback(err);
      } else {
        this._handle_ACK_response(data, (inner_err) => {
          if (inner_err) {
            this._close_after_failed_HEL_ACK();
          }
          callback(inner_err);
        });
      }
    });
    this._send_HELLO_request();
  }

  protected _close_after_failed_HEL_ACK() {
    const sock = this._socket;
    if (sock) {
      // detach first: a close the client starts itself must not run the remote-close path
      this.dispose();
      sock.close(1000, 'OPC-UA: HELLO - ACK failed');
    }
  }

  protected _on_socket_error_after_connection = (evt: CloseEvent) => {
    debugLog(' ClientWSTransport Socket Error', evt);

    // EPIPE : EPIPE (Broken pipe): A write on a pipe, socket, or FIFO for which there is no process to read the
    // data. Commonly encountered at the net and http layers, indicative that the remote side of the stream being
    // written to has been closed.

    // ECONNRESET (Connection reset by peer): A connection was forcibly closed by a peer. This normally results
    // from a loss of the connection on the remote socket due to a timeout or reboot. Commonly encountered via the
    // http and net modu

    if (
      evt.code !== 1000 /* all kinds of errors*/ &&
      evt.code !== 1005 /* 1005 = no status received */
    ) {
      /**
       * @event connection_break
       */
      this.emit('connection_break');
    }
  };

  protected _on_connect_timeout(endpointUrl: string, timeout: number) {
    const sock = this._socket;
    const pendingConnect = this._pending_connect;
    if (!sock || !pendingConnect) {
      return;
    }
    this._pending_connect = undefined;
    // detach first: a close the client starts itself must not run the remote-close path
    this.dispose();
    sock.close(1000, 'OPC-UA: connection attempt timed out');
    pendingConnect(
      new Error(
        'failed to connect: Timeout (' +
          timeout +
          ' ms) while opening the WebSocket to ' +
          endpointUrl
      )
    );
  }

  protected _clear_connect_timer() {
    if (this._connectTimerId) {
      clearTimeout(this._connectTimerId);
      this._connectTimerId = null;
    }
  }

  protected _cleanup_timers() {
    super._cleanup_timers();
    this._clear_connect_timer();
  }

  protected dispose(err?: Error) {
    // before super.dispose(), which runs the pending callback last
    this.off('socket_error', this._on_socket_error_after_connection);
    super.dispose(err);
  }

  protected _fail_pending_callbacks(err?: Error) {
    super._fail_pending_callbacks(err);
    const pendingConnect = this._pending_connect;
    if (pendingConnect) {
      this._pending_connect = undefined;
      pendingConnect(new Error('failed to connect: ' + (err?.message ?? 'Connection aborted')));
    }
  }
}
