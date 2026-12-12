import { BadRequestException, Injectable, PayloadTooLargeException, type CallHandler, type ExecutionContext } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';

import { ALLOWED_DECLARED_TYPES, LOGO_MAX_BYTES } from '../../domain/logo-image';

export const LOGO_FIELD = 'logo';
export const INVALID_LOGO_MESSAGE = 'Invalid logo: send one JPEG, PNG or WebP file of at most 2 MB in the "logo" field';

const Multer = FileInterceptor(LOGO_FIELD, {
  // Memory storage (no `dest`): the 2 MB cap below bounds it, and nothing touches disk.
  limits: { fileSize: LOGO_MAX_BYTES, files: 1, fields: 0, parts: 2, headerPairs: 20, fieldNameSize: 100 },
  // An early, cheap refusal by declared type. It is NOT the type check: the service decides from the bytes.
  fileFilter: (_req, file, callback): void => {
    callback(null, ALLOWED_DECLARED_TYPES.includes(file.mimetype.split(';')[0]?.trim().toLowerCase() ?? ''));
  },
});

/**
 * Multer limits (size, one file, no text fields, the one field name) enforced while the body streams, so an oversize upload is
 * cut off at 2 MB + 1 byte instead of being buffered. profile.md answers 400 for "invalid file type or size", so multer's 413 is
 * translated to the spec's 400. A missing or filtered-out file is left to the service (it is also a 400).
 */
@Injectable()
export class LogoUploadInterceptor extends Multer {
  override async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    try {
      return await super.intercept(context, next);
    } catch (error) {
      if (error instanceof PayloadTooLargeException) {
        throw new BadRequestException(INVALID_LOGO_MESSAGE);
      }
      throw error;
    }
  }
}
