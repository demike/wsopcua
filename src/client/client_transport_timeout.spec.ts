import { vi } from 'vitest';

import { OPCUAClientBase } from './client_base';
import { OPCUAClientOptions } from '../common/client_options';
import { ClientSecureChannelLayer } from '../secure-channel/client_secure_channel_layer';

/**
 * connects a client and returns the transportTimeout of the secure channel it creates; the
 * secure channel is stopped before it touches a transport
 */
async function transportTimeoutOfSecureChannel(options: OPCUAClientOptions) {
  let transportTimeout: number | undefined;
  vi.spyOn(ClientSecureChannelLayer.prototype, 'create').mockImplementation(function (
    this: ClientSecureChannelLayer,
    _endpointUrl: string,
    callback: (err?: Error) => void
  ) {
    transportTimeout = (this as any).transportTimeout;
    callback(new Error('stopped after the secure channel has been created'));
  });

  const client = new OPCUAClientBase({ ...options, connectionStrategy: { maxRetry: 0 } });
  await new Promise<void>((resolve) => client.connect('ws://localhost:4444', () => resolve()));
  return transportTimeout;
}

describe('OPCUAClientBase transportTimeout option', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should hand the transportTimeout to the secure channel', async () => {
    expect(await transportTimeoutOfSecureChannel({ transportTimeout: 5000 })).toBe(5000);
  });

  it('should use the default transport timeout when none is given', async () => {
    expect(await transportTimeoutOfSecureChannel({})).toBe(
      ClientSecureChannelLayer.defaultTransportTimeout
    );
  });

  it('should reject a transportTimeout that is not a positive number', () => {
    expect(() => new OPCUAClientBase({ transportTimeout: -1 })).toThrow(/transportTimeout/);
  });
});
