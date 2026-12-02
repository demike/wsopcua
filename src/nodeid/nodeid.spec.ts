import {
  NodeId,
  coerceNodeId,
  makeNodeId,
  resolveNodeId,
  build_nodid_indexes_for_class_map,
} from './nodeid';
import { assert } from '../assert';
import { ObjectIds } from '../constants/ObjectIds';
import { VariableIds } from '../constants/VariableIds';
import { NodeIdType } from '../generated/NodeIdType';
import { stringToUint8Array } from '../basic-types/DataStream';

beforeAll(() => {
  build_nodid_indexes_for_class_map(ObjectIds);
  build_nodid_indexes_for_class_map(VariableIds);
});

describe('testing NodeIds', function () {
  it('should create a NUMERIC nodeID', function () {
    const nodeId = new NodeId(NodeIdType.Numeric, 23, 2);
    expect(nodeId.value).toBe(23);
    expect(nodeId.namespace).toBe(2);
    expect(nodeId.identifierType).toBe(NodeIdType.Numeric);
    expect(nodeId.toString()).toBe('ns=2;i=23');
  });

  it('should create a NUMERIC nodeID with the largest possible values', function () {
    const nodeId = new NodeId(NodeIdType.Numeric, 0xffffffff, 0xffff);
    expect(nodeId.value).toBe(0xffffffff);
    expect(nodeId.namespace).toBe(0xffff);
    expect(nodeId.identifierType).toBe(NodeIdType.Numeric);
    expect(nodeId.toString()).toBe('ns=65535;i=4294967295');
  });

  it('should raise an error for  NUMERIC nodeID with invalid  values', function () {
    expect(function () {
      const nodeId = new NodeId(NodeIdType.Numeric, -1, -1);
    }).toThrow();
  });

  it('should create a STRING nodeID', function () {
    const nodeId = new NodeId(NodeIdType.String, 'TemperatureSensor', 4);
    expect(nodeId.value).toBe('TemperatureSensor');
    expect(nodeId.namespace).toBe(4);
    expect(nodeId.identifierType).toBe(NodeIdType.String);
    expect(nodeId.toString()).toBe('ns=4;s=TemperatureSensor');
  });

  it('should create a OPAQUE nodeID', function () {
    const buffer = Uint8Array.fromHex('deadbeef');
    const nodeId = new NodeId(NodeIdType.ByteString, buffer, 4);
    expect(nodeId.value).toEqual(buffer);
    expect(nodeId.namespace).toBe(4);
    expect(nodeId.identifierType).toBe(NodeIdType.ByteString);
    expect(nodeId.toString()).toBe('ns=4;b=3q2+7w==');
  });
});

describe('testing coerceNodeId', function () {
  it("should coerce a string of a form 'i=1234'", function () {
    expect(coerceNodeId('i=1234')).toEqual(makeNodeId(1234));
  });

  it("should coerce a string of a form 'ns=2;i=1234'", function () {
    expect(coerceNodeId('ns=2;i=1234')).toEqual(makeNodeId(1234, 2));
  });

  it("should coerce a string of a form 's=TemperatureSensor' ", function () {
    const ref_nodeId = new NodeId(NodeIdType.String, 'TemperatureSensor', 0);
    expect(coerceNodeId('s=TemperatureSensor')).toEqual(ref_nodeId);
  });

  it("should coerce a string of a form 'ns=2;s=TemperatureSensor' ", function () {
    const ref_nodeId = new NodeId(NodeIdType.String, 'TemperatureSensor', 2);
    expect(coerceNodeId('ns=2;s=TemperatureSensor')).toEqual(ref_nodeId);
  });

  it("should coerce a string of a form 'ns=4;s=Test32;datatype=Int32'  (Mika)", function () {
    const ref_nodeId = new NodeId(NodeIdType.String, 'Test32;datatype=Int32', 4);
    expect(coerceNodeId('ns=4;s=Test32;datatype=Int32')).toEqual(ref_nodeId);
    try {
      expect(makeNodeId('ns=4;s=Test32;datatype=Int32')).toEqual(ref_nodeId);
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  it('should coerce a integer', function () {
    expect(coerceNodeId(1234)).toEqual(makeNodeId(1234));
  });

  it('should coerce a OPAQUE buffer as a BYTESTRING', function () {
    const buffer = Uint8Array.fromHex('b1dedadab0b0abba');
    const nodeId = coerceNodeId(buffer);
    expect(nodeId.toString()).toBe('b=sd7a2rCwq7o=');
    expect(nodeId.value).toEqual(buffer);
  });

  it('should coerce a OPAQUE buffer in a string ( with namespace ) ', function () {
    const nodeId = coerceNodeId('ns=0;b=sd7a2rCwq7o=');
    expect(nodeId.identifierType).toBe(NodeIdType.ByteString);
    expect(nodeId.toString()).toBe('b=sd7a2rCwq7o=');
    expect(nodeId.value).toEqual(Uint8Array.fromHex('b1dedadab0b0abba'));
  });
  it('should coerce a OPAQUE buffer in a string ( without namespace ) ', function () {
    const nodeId = coerceNodeId('b=sd7a2rCwq7o=');
    expect(nodeId.identifierType).toBe(NodeIdType.ByteString);
    expect(nodeId.toString()).toBe('b=sd7a2rCwq7o=');
    expect(nodeId.value).toEqual(Uint8Array.fromHex('b1dedadab0b0abba'));
  });

  it('should write OPAQUE identifiers in base64', function () {
    const nodeId = new NodeId(NodeIdType.ByteString, new Uint8Array([0x01, 0x41, 0xff]), 2);
    expect(nodeId.toString()).toBe('ns=2;b=AUH/');
  });

  it('should round trip an OPAQUE nodeId with low and high bytes through its string', function () {
    const bytes = new Uint8Array([0x00, 0x01, 0x0f, 0x10, 0xff]);
    const nodeId = new NodeId(NodeIdType.ByteString, bytes, 3);
    expect(nodeId.toString()).toBe('ns=3;b=AAEPEP8=');

    const coerced = coerceNodeId(nodeId.toString());
    expect(coerced.identifierType).toBe(NodeIdType.ByteString);
    expect(coerced.namespace).toBe(3);
    expect(coerced.value).toEqual(bytes);
    expect(NodeId.sameNodeId(coerced, nodeId)).toBe(true);
  });

  it('should round trip an OPAQUE nodeId whose bytes are all below 0x10', function () {
    const bytes = new Uint8Array([0x00, 0x00, 0x0a, 0x05]);
    const nodeId = new NodeId(NodeIdType.ByteString, bytes);
    expect(coerceNodeId(nodeId.toString()).value).toEqual(bytes);
  });

  it('should round trip an empty OPAQUE nodeId through its string', function () {
    const nodeId = new NodeId(NodeIdType.ByteString, new Uint8Array(0), 1);
    expect(nodeId.toString()).toBe('ns=1;b=');
    const coerced = coerceNodeId(nodeId.toString());
    expect(coerced.identifierType).toBe(NodeIdType.ByteString);
    expect(coerced.value).toEqual(new Uint8Array(0));
    expect(coerced.toString()).toBe('ns=1;b=');
  });

  it('should round trip a null OPAQUE nodeId (b=<null>) through its string', function () {
    // a null ByteString identifier, as produced by decoding a ByteString length of -1
    const nodeId = new NodeId(NodeIdType.ByteString, undefined as unknown as Uint8Array, 1);
    expect(nodeId.toString()).toBe('ns=1;b=<null>');

    const coerced = coerceNodeId(nodeId.toString());
    expect(coerced.identifierType).toBe(NodeIdType.ByteString);
    expect(coerced.namespace).toBe(1);
    expect(coerced.isEmpty()).toBe(true);
    expect(coerced.toString()).toBe('ns=1;b=<null>');

    expect(coerceNodeId('b=<null>').toString()).toBe('b=<null>');
  });
  it('should coerce a GUID node id (without namespace)', function () {
    const nodeId = coerceNodeId('g=1E14849E-3744-470d-8C7B-5F9110C2FA32');
    expect(nodeId.identifierType).toBe(NodeIdType.Guid);
    expect(nodeId.toString()).toBe('g=1E14849E-3744-470D-8C7B-5F9110C2FA32');
    expect(nodeId.value).toBe('1E14849E-3744-470D-8C7B-5F9110C2FA32');
  });
  it('should coerce a GUID node id (with namespace)', function () {
    const nodeId = coerceNodeId('ns=0;g=1E14849E-3744-470d-8C7B-5F9110C2FA32');
    expect(nodeId.identifierType).toBe(NodeIdType.Guid);
    expect(nodeId.toString()).toBe('g=1E14849E-3744-470D-8C7B-5F9110C2FA32');
    expect(nodeId.value).toBe('1E14849E-3744-470D-8C7B-5F9110C2FA32');
  });
  it('should coerce a GUID node id (with lower case)', function () {
    const nodeId = coerceNodeId('ns=0;g=1e14849e-3744-470d-8c7b-5f9110c2fa32');
    expect(nodeId.identifierType).toBe(NodeIdType.Guid);
    expect(nodeId.toString()).toBe('g=1E14849E-3744-470D-8C7B-5F9110C2FA32');
    expect(nodeId.value).toBe('1E14849E-3744-470D-8C7B-5F9110C2FA32');
  });

  it('should not coerce a malformed string to a nodeid', function () {
    let nodeId;

    expect(function () {
      nodeId = coerceNodeId('ThisIsNotANodeId');
    }).toThrow();

    expect(function () {
      nodeId = coerceNodeId('HierarchicalReferences');
    }).toThrow();

    expect(function () {
      nodeId = coerceNodeId('ns=0;s=HierarchicalReferences');
      assert(nodeId !== null);
    }).not.toThrow();
  });

  it('should detect empty Numeric NodeIds', function () {
    const empty_nodeId = makeNodeId(0, 0);
    expect(empty_nodeId.identifierType).toBe(NodeIdType.Numeric);
    expect(empty_nodeId.isEmpty()).toBeTruthy();

    const non_empty_nodeId = makeNodeId(1, 0);
    expect(non_empty_nodeId.isEmpty()).toBeFalsy();
  });
  it('should detect empty String NodeIds', function () {
    // empty string nodeId
    const empty_nodeId = coerceNodeId('ns=0;s=');
    expect(empty_nodeId.identifierType).toBe(NodeIdType.String);
    expect(empty_nodeId.isEmpty()).toBeTruthy();

    const non_empty_nodeId = coerceNodeId('ns=0;s=A');
    expect(non_empty_nodeId.identifierType).toBe(NodeIdType.String);
    expect(non_empty_nodeId.isEmpty()).toBeFalsy();
  });
  it('should detect empty Opaque NodeIds', function () {
    // empty opaque nodeId
    const empty_nodeId = coerceNodeId(new ArrayBuffer(0));
    expect(empty_nodeId.identifierType).toBe(NodeIdType.ByteString);
    expect(empty_nodeId.isEmpty()).toBeTruthy();

    const non_empty_nodeId = coerceNodeId(new ArrayBuffer(1));
    expect(empty_nodeId.identifierType).toBe(NodeIdType.ByteString);
    expect(non_empty_nodeId.isEmpty()).toBeFalsy();
  });
  it('should detect empty GUID NodeIds', function () {
    // empty GUID nodeId
    const empty_nodeId = coerceNodeId('g=00000000-0000-0000-0000-000000000000');
    expect(empty_nodeId.identifierType).toBe(NodeIdType.Guid);
    expect(empty_nodeId.isEmpty()).toBeTruthy();

    const non_empty_nodeId = coerceNodeId('g=00000000-0000-0000-0000-000000000001');
    expect(empty_nodeId.identifierType).toBe(NodeIdType.Guid);
    expect(non_empty_nodeId.isEmpty()).toBeFalsy();
  });

  it('should convert an empty NodeId to  <empty nodeid> string', function () {
    const empty_nodeId = makeNodeId(0, 0);
    expect(empty_nodeId.toString()).toBe('i=0');
  });

  it('should coerce a string nodeid containing special characters', function () {
    // see issue#
    const nodeId = coerceNodeId('ns=3;s={360273AA-F2B9-4A7F-A5E3-37B7074E2529}.MechanicalDomain');
  });

  it('should return the same NodeId if a NodeId is provided', () => {
    const originalNodeId = coerceNodeId('ns=1;s=SomeString');
    const nodeId = coerceNodeId(originalNodeId);
    expect(nodeId).toBe(originalNodeId);
  });
});

describe('resolveNodeId string cache', function () {
  it('should return the same instance for repeated string resolution', () => {
    const first = resolveNodeId('ns=2;s=Cached.Sensor.1');
    const second = resolveNodeId('ns=2;s=Cached.Sensor.1');
    expect(second).toBe(first);
    expect(second.namespace).toBe(2);
    expect(second.value).toBe('Cached.Sensor.1');
  });

  it('should cache numeric string forms too', () => {
    const first = resolveNodeId('ns=3;i=4711');
    const second = resolveNodeId('ns=3;i=4711');
    expect(second).toBe(first);
    expect(second.value).toBe(4711);
  });

  it('should not cache when options are provided', () => {
    const withoutOptions = resolveNodeId('i=123456');
    expect(withoutOptions.namespace).toBe(0);

    // options change the resulting namespace, so that call must not be cached
    // as the plain result
    const withOptions = resolveNodeId('i=123456', 2);
    expect(withOptions.namespace).toBe(2);
    expect(withOptions.value).toBe(123456);

    const withoutOptionsAgain = resolveNodeId('i=123456');
    expect(withoutOptionsAgain).toBe(withoutOptions);
    expect(withoutOptionsAgain.namespace).toBe(0);
  });

  it('should pass NodeId instances straight through', () => {
    const nodeId = makeNodeId(42, 1);
    expect(resolveNodeId(nodeId)).toBe(nodeId);
  });

  it('should still throw for invalid strings', () => {
    expect(function () {
      resolveNodeId('ThisIsNotANodeId');
    }).toThrow();
  });

  it('should stay correct after many distinct ids (bounded cache)', () => {
    const first = resolveNodeId('ns=2;s=Eviction.First');
    for (let i = 0; i < 1200; i++) {
      resolveNodeId('ns=2;s=Eviction.' + i);
    }
    // the first entry may have been evicted, but must still resolve correctly
    const again = resolveNodeId('ns=2;s=Eviction.First');
    expect(again.value).toBe('Eviction.First');
    expect(again.namespace).toBe(2);
    expect(resolveNodeId('ns=2;s=Eviction.First')).toBe(again);
    expect(first).toBeDefined();
  });
});

describe('resolveNodeId options precedence', function () {
  it('should resolve well-known names even when options are given', function () {
    // well-known names are spec-defined, fully qualified ns=0 ids: like an
    // explicitly namespaced id, they are not re-namespaced by options
    // (defaultNamespaceIndex only applies to unqualified ids)
    const withOptions = resolveNodeId('HasComponent', { defaultNamespaceIndex: 2 });
    const withoutOptions = resolveNodeId('HasComponent');
    expect(withOptions).toBe(withoutOptions);
    expect(withOptions.namespace).toBe(0);
    expect(withOptions.value).toBe(47);
  });

  it('should let an explicit namespace win over defaultNamespaceIndex', function () {
    const nodeId = resolveNodeId('ns=2;i=1234', { defaultNamespaceIndex: 5 });
    expect(nodeId.namespace).toBe(2);
    expect(nodeId.value).toBe(1234);
  });

  it('should apply defaultNamespaceIndex to unqualified string ids', function () {
    const nodeId = resolveNodeId('i=2258', { defaultNamespaceIndex: 3 });
    expect(nodeId.namespace).toBe(3);
    expect(nodeId.value).toBe(2258);
  });
});

describe('#sameNodeId', function () {
  const nodeIds = [
    makeNodeId(2, 3),
    makeNodeId(2, 4),
    makeNodeId(4, 3),
    makeNodeId(4, 300),
    new NodeId(NodeIdType.Numeric, 23, 2),
    new NodeId(NodeIdType.String, 'TemperatureSensor', 4),
    new NodeId(NodeIdType.String, 'A very long string very very long string', 4),
    new NodeId(NodeIdType.ByteString, stringToUint8Array('AZERTY'), 4),
  ];
  for (let i = 0; i < nodeIds.length; i++) {
    const nodeId1 = nodeIds[i];
    for (let j = 0; j < nodeIds.length; j++) {
      const nodeId2 = nodeIds[j];
      if (i === j) {
        it(
          "should be true  : #sameNodeId('" +
            nodeId1.toString() +
            "','" +
            nodeId2.toString() +
            "');",
          function () {
            expect(NodeId.sameNodeId(nodeId1, nodeId2)).toBe(true);
          }
        );
      } else {
        it(
          "should be false : #sameNodeId('" +
            nodeId1.toString() +
            "','" +
            nodeId2.toString() +
            "');",
          function () {
            expect(NodeId.sameNodeId(nodeId1, nodeId2)).toBe(false);
          }
        );
      }
    }
  }
});

describe('testing resolveNodeId', function () {
  // some objects
  it("should resolve RootFolder to 'ns=0;i=84' ", function () {
    const ref_nodeId = new NodeId(NodeIdType.Numeric, 84, 0);
    expect(resolveNodeId('RootFolder')).toEqual(ref_nodeId);
    expect(resolveNodeId('RootFolder').toString()).toBe('i=84');
  });

  it("should resolve ObjectsFolder to 'ns=0;i=85' ", function () {
    const ref_nodeId = new NodeId(NodeIdType.Numeric, 85, 0);
    expect(resolveNodeId('ObjectsFolder')).toEqual(ref_nodeId);
    expect(resolveNodeId('ObjectsFolder').toString()).toBe('i=85');
  });

  // Variable
  it("should resolve ServerType_NamespaceArray to 'ns=0;i=2006' ", function () {
    expect(resolveNodeId('ServerType_NamespaceArray').toString()).toBe('i=2006');
  });

  // ObjectType
  it("should resolve FolderType to 'ns=0;i=61' ", function () {
    expect(resolveNodeId('FolderType').toString()).toBe('i=61');
  });

  // VariableType
  it("should resolve AnalogItemType to 'ns=0;i=2368' ", function () {
    expect(resolveNodeId('AnalogItemType').toString()).toBe('i=2368');
  });

  // ReferenceType
  it("should resolve HierarchicalReferences to 'ns=0;i=33' ", function () {
    expect(resolveNodeId('HierarchicalReferences').toString()).toBe('i=33');
  });
});

describe('testing NodeId coercing bug ', function () {
  it('should handle strange string nodeId ', function () {
    expect(coerceNodeId('ns=2;s=S7_Connection_1.db1.0,x0')).toEqual(
      makeNodeId('S7_Connection_1.db1.0,x0', 2)
    );
  });
});

describe('testing NodeId.displayText', function () {
  it('should provide a richer display text when nodeid is known', function () {
    const ref_nodeId = new NodeId(NodeIdType.Numeric, 85, 0);
    expect(ref_nodeId.displayText()).toBe('ObjectsFolder (i=85)');
  });
});

describe('issue#372 coercing & making nodeid string containing semi-column', function () {
  it('should coerce a nodeid string containing a semi-column', function () {
    const nodeId = coerceNodeId('ns=0;s=my;nodeid;with;semicolum');
    expect(nodeId.identifierType).toBe(NodeIdType.String);
    expect(nodeId.value).toBe('my;nodeid;with;semicolum');
  });

  it('should make a nodeid as a string containing semi-column', function () {
    const nodeId = makeNodeId('my;nodeid;with;semicolum');
    expect(nodeId.identifierType).toBe(NodeIdType.String);
    expect(nodeId.value).toBe('my;nodeid;with;semicolum');
  });
});

describe('NodeId string format (OPC UA Part 6 §5.1.12)', function () {
  it.each(['i=13', 'ns=10;i=12345', 'ns=2;s=Demo', 'g=09087E75-8E5E-499B-954F-F2A9603DB28A'])(
    'should write the spec form %s and read it back',
    function (text) {
      expect(coerceNodeId(text).toString()).toBe(text);
    }
  );

  it('should leave out namespace 0', function () {
    expect(new NodeId(NodeIdType.Numeric, 85, 0).toString()).toBe('i=85');
    expect(JSON.stringify({ nodeId: new NodeId(NodeIdType.Numeric, 12, 0) })).toBe(
      '{"nodeId":"i=12"}'
    );
  });

  it('should still read an explicit ns=0', function () {
    const nodeId = coerceNodeId('ns=0;i=85');
    expect(nodeId.namespace).toBe(0);
    expect(nodeId.value).toBe(85);
    expect(nodeId.toString()).toBe('i=85');
  });

  it('should read the base64 opaque identifier of the spec example', function () {
    const nodeId = coerceNodeId('b=M/RbKBsRVkePCePcx24oRA==');
    expect(nodeId.identifierType).toBe(NodeIdType.ByteString);
    expect(nodeId.value).toEqual(Uint8Array.fromHex('33f45b281b1156478f09e3dcc76e2844'));
    expect(nodeId.toString()).toBe('b=M/RbKBsRVkePCePcx24oRA==');
  });

  it('should reject an opaque identifier that is not base64 instead of guessing its bytes', function () {
    expect(() => coerceNodeId('ns=1;b=*not base64*')).toThrow();
  });

  it('should percent encode a ";" in the namespace uri written for a namespace array', function () {
    const nodeId = new NodeId(NodeIdType.Numeric, 5, 1);
    expect(nodeId.toString(['http://opcfoundation.org/UA/', 'urn:a;b'])).toBe('nsu=urn:a%3Bb;i=5');
  });
});
