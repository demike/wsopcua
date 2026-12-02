import { makeExpandedNodeId, ExpandedNodeId, resolveExpandedNodeId } from './expanded_nodeid';
import { makeNodeId } from './nodeid';
import { NodeIdType } from '../generated/NodeIdType';
import { coerceExpandedNodeId } from './expanded_nodeid';

/* global describe, it, require*/

describe('testing ExpandedNodeId', function () {
  it('should create a ExpandedNodeId from a integer', function () {
    const exnodeId = makeExpandedNodeId(1);
    expect(exnodeId.identifierType).toBe(NodeIdType.Numeric);
    expect(exnodeId.value).toBe(1);
    expect(exnodeId.namespace).toBe(0);
    expect(exnodeId.namespaceUri).toBeUndefined();
    expect(exnodeId.serverIndex).toBe(0);
    expect(exnodeId.toString()).toBe('ns=0;i=1');
  });

  it('should create a ExpandedNodeId from a integer', function () {
    const exnodeId = makeExpandedNodeId(1);
    expect(exnodeId.value).toBe(1);
  });
  it('should create a ExpandedNodeId from a ExpandedNodeId', function () {
    const exnodeId1 = new ExpandedNodeId(NodeIdType.Numeric, 1, 2, 'namespaceURI', 3);
    const exnodeId2 = makeExpandedNodeId(exnodeId1);
    expect(exnodeId2.value).toBe(1);
  });
  describe('makeExpandedNodeId from an identifier value, like makeNodeId', function () {
    it('should create a String id from a string', function () {
      const exnodeId = makeExpandedNodeId('myStringID', undefined, 'urn:engel:robot');
      expect(exnodeId.identifierType).toBe(NodeIdType.String);
      expect(exnodeId.value).toBe('myStringID');
      expect(exnodeId.namespace).toBe(0);
      expect(exnodeId.namespaceUri).toBe('urn:engel:robot');
      expect(exnodeId.serverIndex).toBe(0);
    });

    it('should create a String id in the given namespace', function () {
      const exnodeId = makeExpandedNodeId('Sensor.Channel', 2);
      expect(exnodeId.identifierType).toBe(NodeIdType.String);
      expect(exnodeId.value).toBe('Sensor.Channel');
      expect(exnodeId.namespace).toBe(2);
    });

    it('should create a String id from a numeric string, as makeNodeId does', function () {
      const exnodeId = makeExpandedNodeId('123', 1);
      expect(exnodeId.identifierType).toBe(NodeIdType.String);
      expect(exnodeId.value).toBe('123');
      expect(exnodeId.namespace).toBe(1);
    });

    it('should create a Numeric id with a namespace uri from a number', function () {
      const exnodeId = makeExpandedNodeId(1000, undefined, 'urn:engel:robot');
      expect(exnodeId.identifierType).toBe(NodeIdType.Numeric);
      expect(exnodeId.value).toBe(1000);
      expect(exnodeId.namespaceUri).toBe('urn:engel:robot');
    });

    it('should create a Guid id from a GUID string', function () {
      const exnodeId = makeExpandedNodeId('09087e75-8e5e-499b-954f-f2a9603db28a', 3);
      expect(exnodeId.identifierType).toBe(NodeIdType.Guid);
      expect(exnodeId.value).toBe('09087E75-8E5E-499B-954F-F2A9603DB28A');
      expect(exnodeId.namespace).toBe(3);
    });

    it('should create an opaque id from a Uint8Array', function () {
      const bytes = new Uint8Array([1, 2, 3]);
      const exnodeId = makeExpandedNodeId(bytes, 4);
      expect(exnodeId.identifierType).toBe(NodeIdType.ByteString);
      expect(exnodeId.value).toBe(bytes);
      expect(exnodeId.namespace).toBe(4);
    });

    it.each(['i=5', 'ns=1;i=5', 's=x', 'nsu=urn:x;s=y', 'svr=1;i=2'])(
      'should refer to coerceExpandedNodeId for the NodeId syntax "%s"',
      function (value) {
        expect(() => makeExpandedNodeId(value)).toThrow(/coerceExpandedNodeId/);
      }
    );
  });
  it('ExpandedNodeId#toString', function () {
    const exnodeId = new ExpandedNodeId(NodeIdType.Numeric, 1, 2, 'namespaceURI', 3);
    expect(exnodeId.value).toBe(1);
    expect(exnodeId.namespace).toBe(2);
    expect(exnodeId.namespaceUri).toBe('namespaceURI');
    expect(exnodeId.serverIndex).toBe(3);
    expect(exnodeId.toString()).toBe('svr=3;nsu=namespaceURI;ns=2;i=1');
  });

  it('should create a ExpandedNodeId from a NodeId', function () {
    const nodeId = makeNodeId('some_text', 2);
    expect(nodeId.identifierType).toBe(NodeIdType.String);

    const exnodeId = makeExpandedNodeId(nodeId);
    expect(exnodeId.identifierType).toBe(NodeIdType.String);
    expect(exnodeId.value).toBe('some_text');
    expect(exnodeId.namespace).toBe(2);
    expect(exnodeId.namespaceUri).toBeUndefined();
    expect(exnodeId.serverIndex).toBe(0);
    expect(exnodeId.toString()).toBe('ns=2;s=some_text');
  });

  it("coerceExpandedNodeId should coerce 'i=10'", function () {
    const exNodeId = coerceExpandedNodeId('ns=0;i=10');
    expect(exNodeId.toString()).toBe('ns=0;i=10');
  });
  it('coerceExpandedNodeId should coerce an ExpandedNodeId', function () {
    const exNodeId = coerceExpandedNodeId('ns=0;i=10');
    const exNodeId2 = coerceExpandedNodeId(exNodeId);
    expect(exNodeId2.toString()).toBe('ns=0;i=10');
  });

  it('coerceExpandedNodeId should coerce a string with nsu="testuri"', function () {
    const exNodeId = coerceExpandedNodeId('nsu=testuri;i=10');
    expect(exNodeId.toString()).toBe('nsu=testuri;ns=0;i=10');
  });

  it('coerceExpandedNodeId should coerce a string with svr=2', function () {
    const exNodeId = coerceExpandedNodeId('svr=2;i=10');
    expect(exNodeId.toString()).toBe('svr=2;ns=0;i=10');
  });

  it('coerceExpandedNodeId should coerce a string with svr=2 and nsu="testuri"', function () {
    const exNodeId = coerceExpandedNodeId('svr=2;nsu=testuri;i=10');
    expect(exNodeId.toString()).toBe('svr=2;nsu=testuri;ns=0;i=10');
  });
  it('coerceExpandedNodeId should coerce a string with svr=2 and nsu="testuri" and ns=3', function () {
    const exNodeId = coerceExpandedNodeId('svr=2;nsu=testuri;ns=3;i=10');
    expect(exNodeId.namespace).toBe(3);
    expect(exNodeId.namespaceUri).toBe('testuri');
    expect(exNodeId.serverIndex).toBe(2);
    expect(exNodeId.identifierType).toBe(NodeIdType.Numeric);
    expect(exNodeId.value).toBe(10);
    expect(exNodeId.toString()).toBe('svr=2;nsu=testuri;ns=3;i=10');
  });

  it('ExpandedNodeId#toString should zero-pad OPAQUE bytes below 0x10', function () {
    const exNodeId = new ExpandedNodeId(
      NodeIdType.ByteString,
      new Uint8Array([0x01, 0x41, 0xff]),
      2
    );
    expect(exNodeId.toString()).toBe('ns=2;b=0141ff');
    expect(coerceExpandedNodeId(exNodeId.toString()).value).toEqual(
      new Uint8Array([0x01, 0x41, 0xff])
    );
  });

  it('coerceExpandedNodeId should round trip an OPAQUE ExpandedNodeId with nsu and svr', function () {
    const bytes = new Uint8Array([0x00, 0x01, 0x0f, 0x10, 0xff]);
    const exNodeId = new ExpandedNodeId(NodeIdType.ByteString, bytes, 3, 'testuri', 2);
    expect(exNodeId.toString()).toBe('svr=2;nsu=testuri;ns=3;b=00010f10ff');

    const coerced = coerceExpandedNodeId(exNodeId.toString());
    expect(coerced.identifierType).toBe(NodeIdType.ByteString);
    expect(coerced.namespace).toBe(3);
    expect(coerced.namespaceUri).toBe('testuri');
    expect(coerced.serverIndex).toBe(2);
    expect(coerced.value).toEqual(bytes);
    expect(coerced.toString()).toBe(exNodeId.toString());
  });

  [
    'ns=urn:engel:foo;s=myid',
    'ns=-1;s=myId',
    'svr=foo;ns=1;s=myId',
    'ns=1;svr=1;s=myId',
    'nsu=1;s=myId',
    'ns=1;myId',
    'ns=1;val=myId',
    'ns=1;i=myId',
    'ns=1;g=54',
  ].forEach((s) =>
    it(`must fail on invalid expanded node id string ${s}`, () => {
      expect(() => {
        coerceExpandedNodeId(s);
      }).toThrow();
    })
  );

  it('coerceExpandedNodeId should coerce an object with svr=2 and nsu="testuri"', function () {
    const obj = {
      namespaceUri: 'testuri',
      serverIndex: 2,
      value: 10,
    };

    const exNodeId = coerceExpandedNodeId(obj);
    expect(exNodeId.toString()).toBe('svr=2;nsu=testuri;ns=0;i=10');
  });
});

describe('resolveExpandedNodeId', function () {
  it('should pass through the input nodeId if no namespace array is given', () => {
    const nodeId = new ExpandedNodeId(NodeIdType.String, 'test', undefined, 'thenamespace');
    const result = resolveExpandedNodeId(nodeId);
    expect(result).toBe(nodeId);
  });

  it('should pass through the input nodeId if it has a namespace index > 0 set', () => {
    const nodeId = new ExpandedNodeId(NodeIdType.String, 'test', 3, 'thenamespace');
    const result = resolveExpandedNodeId(nodeId);
    expect(result).toBe(nodeId);
  });

  it('should resolve the input nodeId if a valid namespace array is set', () => {
    const namespaceArray = ['http://opcfoundation.org/UA/', 'namespace1', 'thenamespace'];
    const nodeId = new ExpandedNodeId(NodeIdType.String, 'test', undefined, 'thenamespace');
    const result = resolveExpandedNodeId(nodeId, namespaceArray);
    expect(result).not.toBe(nodeId);
    expect(result.namespace).toEqual(2);
  });

  it('should return undefined if no nodeId is given', () => {
    const result = resolveExpandedNodeId(undefined);
    expect(result).toBeUndefined();
  });
});
