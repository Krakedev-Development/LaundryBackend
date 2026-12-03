import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

// Cifrado en reposo de los datos de verificación (imágenes y número de cédula) con
// AES-256-GCM. Cada valor lleva su propio IV y la etiqueta de autenticación; el contexto
// (cliente, envío y tipo) va como dato asociado, así que un valor copiado a otra fila
// no se puede descifrar.
//
// Formato binario: [versión 1 byte][IV 12 bytes][etiqueta 16 bytes][texto cifrado].
// Formato de texto: "v1:" + base64 del formato binario.

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;
const TEXT_PREFIX = 'v1:';

/** Clave de 32 bytes en base64 (44 caracteres) o hexadecimal (64); null si no es válida. */
export function parseKey(raw: string | undefined): Buffer | null {
  const value = raw?.trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    const key = Buffer.from(value, 'base64');
    return key.length === 32 ? key : null;
  }
  return null;
}

export function encryptBytes(key: Buffer, plain: Buffer, context: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function decryptBytes(key: Buffer, blob: Buffer, context: string): Buffer {
  if (blob.length < HEADER_BYTES || blob[0] !== VERSION)
    throw new Error('Formato de cifrado desconocido.');
  const iv = blob.subarray(1, 1 + IV_BYTES);
  const tag = blob.subarray(1 + IV_BYTES, HEADER_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(HEADER_BYTES)), decipher.final()]);
}

export const isEncryptedText = (value: string) => value.startsWith(TEXT_PREFIX);

export function encryptText(key: Buffer, plain: string, context: string): string {
  return TEXT_PREFIX + encryptBytes(key, Buffer.from(plain, 'utf8'), context).toString('base64');
}

export function decryptText(key: Buffer, value: string, context: string): string {
  const blob = Buffer.from(value.slice(TEXT_PREFIX.length), 'base64');
  return decryptBytes(key, blob, context).toString('utf8');
}

// Contextos (dato asociado) de cada valor cifrado.
export const documentContext = (customerId: string, submission: number, type: string) =>
  `kyc-document:${customerId}:${submission}:${type}`;
export const cedulaContext = (customerId: string) => `kyc-cedula:${customerId}`;

/** Cédula enmascarada para listados: solo los últimos cuatro dígitos. */
export const maskCedula = (value: string) => `******${value.slice(-4)}`;

const NOT_CONFIGURED = 'El cifrado de documentos de verificación no está configurado.';

@Injectable()
export class KycCrypto {
  private readonly key: Buffer | null;

  constructor(config: ConfigService) {
    this.key = parseKey(config.get<string>('KYC_ENCRYPTION_KEY'));
  }

  private requireKey(): Buffer {
    if (!this.key) throw new ServiceUnavailableException(NOT_CONFIGURED);
    return this.key;
  }

  encryptDocument(customerId: string, submission: number, type: string, data: Buffer) {
    return encryptBytes(this.requireKey(), data, documentContext(customerId, submission, type));
  }

  decryptDocument(customerId: string, submission: number, type: string, data: Buffer) {
    return decryptBytes(this.requireKey(), data, documentContext(customerId, submission, type));
  }

  encryptCedula(customerId: string, value: string) {
    return encryptText(this.requireKey(), value, cedulaContext(customerId));
  }

  // Los valores anteriores al cifrado siguen en claro hasta correr `pnpm db:kyc:encrypt`.
  cedula(customerId: string, stored: string | null): string | null {
    if (!stored) return null;
    if (!isEncryptedText(stored)) return stored;
    return decryptText(this.requireKey(), stored, cedulaContext(customerId));
  }

  maskedCedula(customerId: string, stored: string | null): string | null {
    if (!stored) return null;
    // Sin clave no se puede descifrar, pero el listado no debe caerse por eso.
    if (isEncryptedText(stored) && !this.key) return '**********';
    const plain = this.cedula(customerId, stored);
    return plain ? maskCedula(plain) : null;
  }
}
