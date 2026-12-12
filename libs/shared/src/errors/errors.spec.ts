import { AppError } from './app-error';
import { APP_ERROR_STATUS_MAP, isMappedAppErrorCode, statusForAppErrorCode } from './app-error-status-map';
import { buildAppErrorEnvelope, buildInternalErrorEnvelope, httpPhrase } from './error-envelope';
import { SHARED_APP_ERROR_CLASSES } from './shared-error-classes.testing';
import { InvalidCursorError, NotFoundError } from './shared-errors';

class UnmappedError extends AppError {
  readonly code = 'SOMETHING_UNMAPPED';
}

describe('AppError', () => {
  it('should carry code, name and a context that is separate from the message', () => {
    const err = new NotFoundError('Product not found.', { productId: 'p-1', table: 'catalog.product' });

    expect(err.code).toBe('NOT_FOUND');
    expect(err.name).toBe('NotFoundError');
    expect(err.message).toBe('Product not found.');
    expect(err.context).toEqual({ productId: 'p-1', table: 'catalog.product' });
  });
});

describe('APP_ERROR_STATUS_MAP', () => {
  it('should map every shared AppError code', () => {
    for (const ErrorClass of SHARED_APP_ERROR_CLASSES) {
      const instance = new (ErrorClass as unknown as new () => AppError)();

      expect(APP_ERROR_STATUS_MAP).toHaveProperty(instance.code);
    }
  });

  it('should map the codes the spec names', () => {
    expect(APP_ERROR_STATUS_MAP).toMatchObject({
      PRODUCT_NOT_FOUND: 404,
      CATEGORY_NOT_FOUND: 404,
      OFFER_NOT_FOUND: 404,
      INSUFFICIENT_INVENTORY: 409,
      CART_ITEM_NOT_FOUND: 404,
      INSUFFICIENT_STOCK: 422,
      CART_LIMIT_REACHED: 422,
      FORBIDDEN_OPERATION: 403,
      CURRENCY_SCALE_UNAVAILABLE: 500,
      INVALID_CURSOR: 400,
    });
  });

  it('should not treat inherited Object properties as mapped codes', () => {
    for (const code of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(isMappedAppErrorCode(code)).toBe(false);
      expect(statusForAppErrorCode(code)).toBe(422);
    }
    expect(isMappedAppErrorCode('NOT_FOUND')).toBe(true);
  });

  it('should fall back to 422 for an unmapped code', () => {
    expect(statusForAppErrorCode('SOMETHING_UNMAPPED')).toBe(422);
  });
});

describe('error envelope', () => {
  it('should build an AppError envelope without leaking context', () => {
    const envelope = buildAppErrorEnvelope(new InvalidCursorError({ reason: 'select * from catalog.product' }));

    expect(envelope).toEqual({ statusCode: 400, error: 'INVALID_CURSOR', message: 'The pagination cursor is invalid.' });
    expect(JSON.stringify(envelope)).not.toContain('select');
  });

  it('should report an unmapped AppError as 422', () => {
    expect(buildAppErrorEnvelope(new UnmappedError('nope')).statusCode).toBe(422);
  });

  it('should build a generic internal envelope', () => {
    expect(buildInternalErrorEnvelope()).toEqual({
      statusCode: 500,
      error: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred.',
    });
  });

  it('should name HTTP phrases', () => {
    expect(httpPhrase(404)).toBe('Not Found');
    expect(httpPhrase(599)).toBe('Internal Server Error');
    expect(httpPhrase(418)).toBe('Error');
  });
});
