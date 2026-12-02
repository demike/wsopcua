import { ClientSession } from '../client/client_session';
import { OPCUAClient } from '../client/opcua_client';
import { PEMDERCertificateStore } from '../common/certificate_store';
import { MessageSecurityMode } from '../generated';
import { getCryptoFactory, SecurityPolicy } from '../secure-channel';
import { decryptBufferWithDerivedKeys, encryptBufferWithDerivedKeys } from '../crypto/';

import {
  DEFAULT_CLIENT_OPTIONS,
  E2ETestController,
  getE2ETestController,
  OPCUA_TEST_SERVER_URI,
} from './utils/test_server_controller';
import { computeDerivedKeys } from '../secure-channel/security_policy';

const describeBrowserOnly = typeof window !== 'undefined' ? describe : describe.skip;

describe('OPCUA-Session Activation', function () {
  describe('securitynone', () => {
    let controller: E2ETestController;
    beforeAll(async () => {
      controller = getE2ETestController();
      await controller.startTestServer();
    });

    afterAll(async () => {
      try {
        await controller.stopTestServer();
      } catch (e) {
        console.warn('error stopping test server', e);
      }
    });
    it('should do username password authentication', async () => {
      const client = new OPCUAClient(DEFAULT_CLIENT_OPTIONS);
      let session: ClientSession | undefined;

      await client.connectP(OPCUA_TEST_SERVER_URI /* 'ws://sjuticd.engel.int:4444' */);
      try {
        session = await client.createSessionP({
          userIdentityInfo: { userName: 'john', password: 'john_pw' },
        });
        expect(session).toBeTruthy();
      } finally {
        await session?.closeP();
        await client.disconnectP();
      }
    });

    it('should change the identity of a session, also to the same user again', async () => {
      const client = new OPCUAClient(DEFAULT_CLIENT_OPTIONS);
      let session: ClientSession | undefined;
      await client.connectP(OPCUA_TEST_SERVER_URI);
      try {
        session = await client.createSessionP({
          userIdentityInfo: { userName: 'john', password: 'john_pw' },
        });
        expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });

        // the same user again: an ordinary ActivateSession
        await session.changeIdentityP({ userName: 'john', password: 'john_pw' });
        expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });

        await session.changeIdentityP(null);
        expect(session.userIdentity).toEqual({ type: 'anonymous' });

        // a refused identity leaves the session with its current one, still usable
        await expect(
          session.changeIdentityP({ userName: 'john', password: 'wrong_pw' })
        ).rejects.toThrow();
        expect(session.userIdentity).toEqual({ type: 'anonymous' });

        await session.changeIdentityP({ userName: 'john', password: 'john_pw' });
        expect(session.userIdentity).toEqual({ type: 'userName', userName: 'john' });
        const { value } = await session.readVariableValueP('i=2258');
        expect(value.value?.value).toBeInstanceOf(Date);
      } finally {
        await session?.closeP();
        await client.disconnectP();
      }
    });

    it('should fail authentication with wrong username / password', async () => {
      const client = new OPCUAClient(DEFAULT_CLIENT_OPTIONS);
      await client.connectP(OPCUA_TEST_SERVER_URI);
      try {
        await client.createSessionP({
          userIdentityInfo: { userName: 'wrong_user', password: 'wrong_pw' },
        });
        fail('authentication with wrong username/password should have failed');
      } catch (err) {
        expect(err).toBeDefined();
      } finally {
        await client.disconnectP();
      }
    });
  });
  describeBrowserOnly('security: sign', () => {
    let controller: E2ETestController;
    beforeAll(async () => {
      controller = getE2ETestController();
      await controller.startTestServer();
    });

    afterAll(async () => {
      try {
        await controller.stopTestServer();
      } catch (e) {
        console.warn('error stopping test server', e);
      }
    });

    [
      SecurityPolicy.Basic256Sha256,
      SecurityPolicy.Aes128_Sha256_RsaOaep,
      //  SecurityPolicy.Aes256_Sha256_RsaPss, // TODO enable this policy
    ].forEach((policy) =>
      it('should do username password authentication', async () => {
        const clientCertPEM = await fetch('base/src/test-util/test_cert.pem').then((r) => r.text());
        const privateKeyPEM = await fetch('base/src/test-util/test_privatekey.pem').then((r) =>
          r.text()
        );

        const client = new OPCUAClient({
          ...DEFAULT_CLIENT_OPTIONS,
          securityMode: MessageSecurityMode.Sign,
          securityPolicy: policy,
          clientCertificateStore: new PEMDERCertificateStore(clientCertPEM, privateKeyPEM),
        });

        let session: ClientSession | undefined;
        await client.connectP(OPCUA_TEST_SERVER_URI);

        try {
          session = await client.createSessionP({
            userIdentityInfo: { userName: 'john', password: 'john_pw' },
          });
          expect(session.isChannelValid()).toBeTruthy();
        } catch (err) {
          fail(err);
        } finally {
          await session?.closeP();
          await client.disconnectP();
        }
      })
    );
  });
  describeBrowserOnly('security: sign and encrypt', () => {
    let controller: E2ETestController;
    beforeAll(async () => {
      controller = getE2ETestController();
      await controller.startTestServer();
    });

    afterAll(async () => {
      try {
        await controller.stopTestServer();
      } catch (e) {
        console.warn('error stopping test server', e);
      }
    });

    [
      SecurityPolicy.Basic256Sha256,
      SecurityPolicy.Aes128_Sha256_RsaOaep,
      //  SecurityPolicy.Aes256_Sha256_RsaPss, // TODO enable this policy
    ].forEach((policy) =>
      it(`should do username password authentication: ${policy}`, async () => {
        const clientCertPEM = await fetch('base/src/test-util/test_cert.pem').then((r) => r.text());
        const privateKeyPEM = await fetch('base/src/test-util/test_privatekey.pem').then((r) =>
          r.text()
        );

        const client = new OPCUAClient({
          ...DEFAULT_CLIENT_OPTIONS,
          securityMode: MessageSecurityMode.SignAndEncrypt,
          securityPolicy: policy,
          clientCertificateStore: new PEMDERCertificateStore(clientCertPEM, privateKeyPEM),
        });

        let session: ClientSession | undefined;
        await client.connectP(OPCUA_TEST_SERVER_URI);

        try {
          session = await client.createSessionP({
            userIdentityInfo: { userName: 'john', password: 'john_pw' },
          });
          expect(session.isChannelValid()).toBeTruthy();
        } catch (err) {
          fail(err);
        } finally {
          await session?.closeP();
          await client.disconnectP();
        }
      })
    );
  });
});

[
  SecurityPolicy.Basic256Sha256,
  SecurityPolicy.Basic256,
  SecurityPolicy.Aes128_Sha256_RsaOaep,
  SecurityPolicy.Aes256_Sha256_RsaPss,
].forEach((policy) =>
  describeBrowserOnly(`asymmetric encrypt decrypt sing verify: ${policy}`, () => {
    it('should encrypt decrypt with a PEM certificate and private key', async () => {
      const clientCertPEM = await fetch('base/src/test-util/test_cert.pem').then((r) => r.text());
      const privateKeyPEM = await fetch('base/src/test-util/test_privatekey.pem').then((r) =>
        r.text()
      );

      const store = new PEMDERCertificateStore(clientCertPEM, privateKeyPEM);

      const factory = getCryptoFactory(policy);
      if (!factory) {
        fail('missing factory');
        return;
      }
      const publicKey = await factory.generatePublicKeyFromDER(store.getCertificate());
      const privateKey = store.getPrivateKey();

      const block = new Uint8Array(512);
      for (let i = 0; i < 512; i++) {
        block[i] = i;
      }

      const encrypted = await factory.asymmetricEncrypt(block, publicKey);
      const decrypted = await factory.asymmetricDecrypt(encrypted, privateKey);

      expect(block).toEqual(new Uint8Array(decrypted));
    });

    it('should sign and verify with a PEM certificate and private key', async () => {
      const clientCertPEM = await fetch('base/src/test-util/test_cert.pem').then((r) => r.text());
      const privateKeyPEM = await fetch('base/src/test-util/test_privatekey.pem').then((r) =>
        r.text()
      );

      const store = new PEMDERCertificateStore(clientCertPEM, privateKeyPEM);

      const factory = getCryptoFactory(policy);

      if (!factory) {
        fail('missing factory');
        return;
      }

      const block = new Uint8Array(512);
      for (let i = 0; i < 512; i++) {
        block[i] = i;
      }

      const signature = await factory.asymmetricSign(block, store.getPrivateKey());
      const isVerified = await factory.asymmetricVerify(
        block,
        new Uint8Array(signature),
        store.getCertificate()
      );

      expect(isVerified).toBeTruthy();
    });
  })
);

describe('symmetric encrypt decrypt', () => {
  [
    SecurityPolicy.Basic256Sha256,
    SecurityPolicy.Basic256,
    SecurityPolicy.Aes128_Sha256_RsaOaep,
    SecurityPolicy.Aes256_Sha256_RsaPss,
  ].forEach((policy) =>
    it('should encrypt decrypt with a PEM certificate and private key', async () => {
      const factory = getCryptoFactory(policy);
      if (!factory) {
        fail('missing factory');
        return;
      }

      const serverNonce = crypto.getRandomValues(new Uint8Array(32));
      const clientNonce = crypto.getRandomValues(new Uint8Array(32));

      const derivedKeys = await computeDerivedKeys(factory, serverNonce, clientNonce);

      if (!derivedKeys.derivedServerKeys) {
        throw new Error('missing derived keys');
      }

      const block = new Uint8Array(512);
      for (let i = 0; i < 512; i++) {
        block[i] = i;
      }

      const encrypted = await encryptBufferWithDerivedKeys(block, derivedKeys.derivedServerKeys);
      const decrypted = await decryptBufferWithDerivedKeys(
        encrypted,
        derivedKeys.derivedServerKeys
      );

      expect(block).toEqual(new Uint8Array(decrypted));
    })
  );
});
