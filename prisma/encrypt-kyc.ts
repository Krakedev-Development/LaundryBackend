// Cifra los datos de verificación guardados antes de que existiera el cifrado:
// las imágenes con encrypted = false y los números de cédula en claro.
//
// Por defecto solo muestra cuántos registros cifraría. Para ejecutar de verdad:
//   pnpm db:kyc:encrypt --apply
//
// Requiere KYC_ENCRYPTION_KEY en el entorno. Se puede repetir: lo ya cifrado se omite.
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import {
  cedulaContext,
  documentContext,
  encryptBytes,
  encryptText,
  isEncryptedText,
  parseKey,
} from '../src/kyc/kyc-crypto';

const apply = process.argv.includes('--apply');

async function main() {
  const key = parseKey(process.env.KYC_ENCRYPTION_KEY);
  if (!key)
    throw new Error(
      'Falta KYC_ENCRYPTION_KEY o no es válida (32 bytes en base64 o hexadecimal).',
    );
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Falta DATABASE_URL.');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    const documents = await prisma.kycDocument.findMany({
      where: { encrypted: false, data: { not: null } },
      select: { id: true, customerId: true, submission: true, type: true },
    });
    const customers = (
      await prisma.customer.findMany({
        where: { kycDocumentNumber: { not: null } },
        select: { id: true, kycDocumentNumber: true },
      })
    ).filter((c) => !isEncryptedText(c.kycDocumentNumber!));

    console.log(`Imágenes sin cifrar: ${documents.length}`);
    console.log(`Cédulas sin cifrar: ${customers.length}`);
    if (!apply) {
      console.log('Modo de prueba: no se cambió nada. Agrega --apply para cifrar.');
      return;
    }

    // Una imagen a la vez: cada una puede pesar varios megabytes.
    for (const d of documents) {
      await prisma.$transaction(async (tx) => {
        const row = await tx.kycDocument.findUnique({ where: { id: d.id } });
        if (!row?.data || row.encrypted) return;
        const data = encryptBytes(
          key,
          Buffer.from(row.data),
          documentContext(d.customerId, d.submission, d.type),
        );
        await tx.kycDocument.update({
          where: { id: d.id },
          data: { data: new Uint8Array(data), encrypted: true },
        });
      });
    }
    for (const c of customers) {
      await prisma.customer.updateMany({
        where: { id: c.id, kycDocumentNumber: c.kycDocumentNumber },
        data: {
          kycDocumentNumber: encryptText(key, c.kycDocumentNumber!, cedulaContext(c.id)),
        },
      });
    }
    console.log('Listo: los datos de verificación quedaron cifrados.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
