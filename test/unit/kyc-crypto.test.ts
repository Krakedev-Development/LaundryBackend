import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  cedulaContext,
  decryptBytes,
  decryptText,
  documentContext,
  encryptBytes,
  encryptText,
  isEncryptedText,
  maskCedula,
  parseKey,
} from '../../src/kyc/kyc-crypto';

const key = randomBytes(32);

describe('clave de cifrado de KYC', () => {
  it('acepta 32 bytes en base64 o hexadecimal', () => {
    assert.equal(parseKey(key.toString('base64'))?.length, 32);
    assert.equal(parseKey(key.toString('hex'))?.length, 32);
  });
  it('rechaza claves vacías, cortas o con otro formato', () => {
    assert.equal(parseKey(undefined), null);
    assert.equal(parseKey(''), null);
    assert.equal(parseKey(randomBytes(16).toString('base64')), null);
    assert.equal(parseKey('una-frase-cualquiera-que-no-es-una-clave-valida'), null);
  });
});

describe('cifrado AES-256-GCM', () => {
  const ctx = documentContext('cliente-1', 1, 'SELFIE');

  it('descifra lo cifrado y cada cifrado usa un IV distinto', () => {
    const plain = randomBytes(500);
    const a = encryptBytes(key, plain, ctx);
    const b = encryptBytes(key, plain, ctx);
    assert.notDeepEqual(a, b);
    assert.deepEqual(decryptBytes(key, a, ctx), plain);
  });

  it('falla con otra clave, otro contexto o un byte alterado', () => {
    const blob = encryptBytes(key, randomBytes(100), ctx);
    assert.throws(() => decryptBytes(randomBytes(32), blob, ctx));
    // Copiar la imagen a otro cliente u otro tipo no permite leerla.
    assert.throws(() => decryptBytes(key, blob, documentContext('cliente-2', 1, 'SELFIE')));
    assert.throws(() => decryptBytes(key, blob, documentContext('cliente-1', 1, 'ID_FRONT')));
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => decryptBytes(key, tampered, ctx));
    assert.throws(() => decryptBytes(key, Buffer.from([2, 0, 0]), ctx));
  });

  it('cifra la cédula como texto con prefijo de versión', () => {
    const stored = encryptText(key, '0912345675', cedulaContext('cliente-1'));
    assert.ok(isEncryptedText(stored));
    assert.equal(stored.includes('0912345675'), false);
    assert.equal(decryptText(key, stored, cedulaContext('cliente-1')), '0912345675');
    assert.throws(() => decryptText(key, stored, cedulaContext('cliente-2')));
    assert.equal(isEncryptedText('0912345675'), false);
  });

  it('enmascara la cédula dejando los últimos cuatro dígitos', () => {
    assert.equal(maskCedula('0912345675'), '******5675');
  });
});
