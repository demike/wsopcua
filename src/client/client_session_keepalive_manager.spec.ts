import { ClientSessionKeepAliveManager } from './client_session_keepalive_manager';
import { vi } from 'vitest';
import { ClientSession } from './client_session';
import { OPCUAClient } from './opcua_client';
import { DataValue } from '../data-value';
import { Variant, DataType } from '../variant';
import { StatusCodes } from '../constants';

describe('ClientSessionKeepAliveManager.isSessionStillAlive', () => {
  it('should treat a BadInvalidTimestamp service fault as still alive', () => {
    const err = Object.assign(new Error('serviceResult = BadInvalidTimestamp'), {
      response: { responseHeader: { serviceResult: StatusCodes.BadInvalidTimestamp } },
    });
    expect(ClientSessionKeepAliveManager.isSessionStillAlive(err)).toBe(true);
  });

  it('should treat a BadInvalidTimestamp mentioned only in the message as still alive', () => {
    const err = new Error(' serviceResult = BadInvalidTimestamp (0x80230000) returned by server');
    expect(ClientSessionKeepAliveManager.isSessionStillAlive(err)).toBe(true);
  });

  it('should NOT treat a genuine connection failure as still alive', () => {
    const err = new Error('Transport disconnected');
    expect(ClientSessionKeepAliveManager.isSessionStillAlive(err)).toBe(false);
  });

  it('should NOT treat other service faults as still alive', () => {
    const err = Object.assign(new Error('serviceResult = BadSessionIdInvalid'), {
      response: { responseHeader: { serviceResult: StatusCodes.BadSessionIdInvalid } },
    });
    expect(ClientSessionKeepAliveManager.isSessionStillAlive(err)).toBe(false);
  });
});

describe('ClientSessionKeepAliveManager with a throwing keepalive listener', () => {
  it('keeps pinging and reports no failure when a session keepalive listener throws', () => {
    const tasks: VoidFunction[] = [];
    const queueMicrotask = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((task) => tasks.push(task) && undefined);
    try {
      const session = new ClientSession(new OPCUAClient({}));
      session.timeout = 3000;
      // the last server contact is long ago, so ping_server sends a read
      vi.spyOn(session, 'lastResponseReceivedTime', 'get').mockReturnValue(0);
      const read = vi.spyOn(session, 'readVariableValue').mockImplementation(((
        _nodeId: unknown,
        callback: any
      ) => {
        callback(
          null,
          new DataValue({ value: new Variant({ dataType: DataType.Int32, value: 0 }) })
        );
      }) as any);

      const listenerError = new Error('application keepalive listener failure');
      session.on('keepalive', () => {
        throw listenerError;
      });
      const keepaliveFailure = vi.fn();
      session.on('keepalive_failure', keepaliveFailure);

      session.startKeepAliveManager();
      const manager = (session as any)._keepAliveManager as ClientSessionKeepAliveManager;
      const pinged = vi.fn();
      manager.ping_server(pinged);

      expect(read).toHaveBeenCalledTimes(1);
      expect(pinged).toHaveBeenCalledTimes(1);
      expect(keepaliveFailure).not.toHaveBeenCalled();
      expect((session as any)._keepAliveManager).toBe(manager);
      // the listener error is not swallowed: it is re-thrown in a microtask
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toThrow(listenerError);

      session.stopKeepAliveManager();
    } finally {
      queueMicrotask.mockRestore();
    }
  });
});
