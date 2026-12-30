import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { Prisma } from '../../generated/prisma/client';

interface MappedError {
  status: number;
  message: string;
  error: string;
  retryAfter?: number;
}

const MAPPINGS: Record<string, MappedError> = {
  P2002: { status: HttpStatus.CONFLICT, message: 'El registro ya existe.', error: 'Conflict' },
  P2025: { status: HttpStatus.NOT_FOUND, message: 'El recurso no existe.', error: 'Not Found' },
  P2034: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message: 'El servicio está ocupado; reintenta.',
    error: 'Service Unavailable',
    retryAfter: 1,
  },
};

const INTERNAL: MappedError = {
  status: HttpStatus.INTERNAL_SERVER_ERROR,
  message: 'Internal server error',
  error: 'Internal Server Error',
};

// Traduce errores conocidos de Prisma a respuestas HTTP sin exponer su mensaje al cliente.
@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(PrismaExceptionFilter.name);

  catch(exception: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost): void {
    const mapped = MAPPINGS[exception.code] ?? INTERNAL;
    const meta = exception.meta ?? {};
    const target = meta.target ?? meta.modelName ?? meta.model;
    if (mapped === INTERNAL)
      this.logger.error(`Error de Prisma sin mapear: ${exception.code} (${String(target ?? 'sin meta')})`);
    else this.logger.warn(`Error de Prisma ${exception.code} (${String(target ?? 'sin meta')}) -> ${mapped.status}`);
    const res = host.switchToHttp().getResponse<Response>();
    if (mapped.retryAfter !== undefined) res.setHeader('Retry-After', String(mapped.retryAfter));
    res.status(mapped.status).json({
      statusCode: mapped.status,
      message: mapped.message,
      error: mapped.error,
    });
  }
}
