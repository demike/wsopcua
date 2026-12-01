import { vi } from 'vitest';

import { OPCUAClientBase } from './client_base';
import { FindServersOnNetworkResponse } from '../generated/FindServersOnNetworkResponse';
import { ServerOnNetwork } from '../generated/ServerOnNetwork';
import { ReadResponse } from '../generated/ReadResponse';

/**
 * an OPCUAClientBase whose message transaction answers with the given response,
 * so findServersOnNetwork can be exercised without a transport.
 */
function makeClient(response: unknown) {
  const client = new OPCUAClientBase({});
  (client as any)._secureChannel = {};
  vi.spyOn(client as any, 'performMessageTransaction').mockImplementation((...args: any[]) => {
    const callback = args[1] as (err: Error | null, response: unknown) => void;
    callback(null, response);
  });
  return client;
}

function findServersOnNetwork(client: OPCUAClientBase) {
  return new Promise<{
    err: Error | null;
    servers?: ServerOnNetwork[];
    lastCounterResetTime?: Date;
  }>((resolve) => {
    client.findServersOnNetwork(null, (err, servers, lastCounterResetTime) =>
      resolve({ err, servers, lastCounterResetTime })
    );
  });
}

describe('OPCUAClientBase#findServersOnNetwork', () => {
  it('should deliver the servers and the lastCounterResetTime of the response', async () => {
    const lastCounterResetTime = new Date('2026-01-02T03:04:05Z');
    const server = new ServerOnNetwork({ recordId: 1, serverName: 'srv' });
    const client = makeClient(
      new FindServersOnNetworkResponse({ lastCounterResetTime, servers: [server] })
    );

    const result = await findServersOnNetwork(client);

    expect(result.err).toBeNull();
    expect(result.servers).toEqual([server]);
    expect(result.lastCounterResetTime).toEqual(lastCounterResetTime);
  });

  it('should deliver an empty array when no server was found', async () => {
    const client = makeClient(new FindServersOnNetworkResponse({ servers: [] }));

    await expect(client.findServersOnNetworkP({})).resolves.toEqual([]);
  });

  it('should fail with an error instead of never answering on an unexpected response', async () => {
    const client = makeClient(new ReadResponse({}));

    const result = await findServersOnNetwork(client);

    expect(result.err).toBeInstanceOf(Error);
    expect(result.err?.message).toBe('Internal Error');
    expect(result.servers).toBeUndefined();
  });

  it('should reject the promise on an unexpected response', async () => {
    const client = makeClient(undefined);

    await expect(client.findServersOnNetworkP({})).rejects.toThrow('Internal Error');
  });
});
