/** A fixed ML-DSA key in place of org-pq-key.ts, for tests that seal without a key volume. */
import { mlDsaFingerprint, mlDsaKeyPair, mlDsaPublicKeyToPem } from '../ml-dsa';

const { publicKey, secretKey } = mlDsaKeyPair(new Uint8Array(32).fill(42));
export const TEST_PQ_KEY = { keyId: 'pq-key', fingerprint: mlDsaFingerprint(publicKey), publicKeyPem: mlDsaPublicKeyToPem(publicKey), secretKey };
export const getOrCreateOrgPqKey = async () => TEST_PQ_KEY;
