import { Injectable, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { createGlobalValidationPipe, GlobalExceptionFilter, UnauthorizedError, type AuthenticatedRequest, type JwtClaims } from '@lib/shared';

import { CartController } from './cart.controller';
import { CartService } from './cart.service';
import type { CartView } from '../../domain/cart-view';
import { CartItemNotFoundError, InsufficientStockError, OfferNotFoundError } from '../../domain/errors/cart-errors';

const USER = '019b0000-0000-7000-8000-000000000001';
const OTHER = '019b0000-0000-7000-8000-000000000002';
const OFFER = '019b0000-0000-7000-8000-000000000041';
const ITEM = '019b0000-0000-7000-8000-000000000051';
const ASOF = new Date('2026-03-15T06:00:00.000Z');

const view = (): CartView => ({
  id: 'c',
  displayCurrency: 'THB',
  items: [
    {
      id: ITEM,
      offerId: OFFER,
      productTitle: 'P',
      variantLabel: null,
      sellerId: 's',
      sellerName: 'Acme',
      quantity: 1,
      effectivePrice: { amount: '1.00', currency: 'USD', priceType: 'LIST', displayAmount: '34.40', displayCurrency: 'THB', fxRate: '34.40000000', fxAsOf: ASOF, fxStale: false },
      lineTotal: { amount: '1.00', currency: 'USD', displayAmount: '34.40', displayCurrency: 'THB', fxAsOf: ASOF, fxStale: false },
      availableQty: 3,
      offerStatus: 'ACTIVE',
      stale: false,
      unavailableReason: null,
    },
  ],
  groups: [{ sellerId: 's', sellerName: 'Acme', currency: 'USD', cartItemIds: [ITEM], subtotal: '1.00', displaySubtotal: '34.40', displayCurrency: 'THB', fxAsOf: ASOF, fxStale: false }],
  itemSubtotal: { displayAmount: '34.40', displayCurrency: 'THB', fxAsOf: ASOF, fxStale: false, complete: true },
  shippingTotal: { displayAmount: '0.00', displayCurrency: 'THB' },
  taxTotal: { displayAmount: '0.00', displayCurrency: 'THB' },
  grandTotal: { displayAmount: '34.40', displayCurrency: 'THB', fxAsOf: ASOF, fxStale: false, complete: true },
  updatedAt: ASOF,
});

/** Stands in for the global JwtAuthGuard: the `x-test-roles` header becomes the claims, no header is a 401. The RolesGuard under test is the real one. */
@Injectable()
class FakeJwtGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest & { headers: Record<string, string> }>();
    const roles = req.headers['x-test-roles'];
    if (roles === undefined) {
      throw new UnauthorizedError('Authentication required.');
    }
    req.user = {
      sub: req.headers['x-test-sub'] ?? USER,
      roles: roles.split(',').filter((r) => r !== '') as JwtClaims['roles'],
      email_verified: true,
      account_type: 'B2C',
      seller_kyc_status: null,
      seller_suspension_status: null,
      iat: 0,
      exp: 0,
    };
    return true;
  }
}

type Mocked = Record<'getCart' | 'addItem' | 'updateItemQuantity' | 'removeItem' | 'clearCart' | 'mergeGuestCart', jest.Mock>;

describe('CartController (HTTP)', () => {
  let app: INestApplication;
  let service: Mocked;
  const http = (): App => app.getHttpServer() as App;
  const buyer = { 'x-test-roles': 'BUYER' };

  beforeEach(async () => {
    service = {
      getCart: jest.fn().mockResolvedValue(view()),
      addItem: jest.fn().mockResolvedValue(view()),
      updateItemQuantity: jest.fn().mockResolvedValue(view()),
      removeItem: jest.fn().mockResolvedValue(undefined),
      clearCart: jest.fn().mockResolvedValue(undefined),
      mergeGuestCart: jest.fn(),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [CartController],
      providers: [{ provide: CartService, useValue: service }, { provide: APP_GUARD, useClass: FakeJwtGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(createGlobalValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('auth', () => {
    it('should answer 401 with no token on every route', async () => {
      await request(http()).get('/api/cart').expect(401);
      await request(http()).post('/api/cart/items').send({ offerId: OFFER, quantity: 1 }).expect(401);
      await request(http()).patch(`/api/cart/items/${ITEM}`).send({ quantity: 1 }).expect(401);
      await request(http()).delete(`/api/cart/items/${ITEM}`).expect(401);
      await request(http()).delete('/api/cart').expect(401);
      await request(http()).post('/api/cart/merge').send({ guestItems: [] }).expect(401);
    });

    it.each([['SELLER'], ['ADMIN'], ['']])('should answer 403 for a token whose roles are [%s] on every route, before the service runs', async (roles) => {
      const h = { 'x-test-roles': roles };
      await request(http()).get('/api/cart').set(h).expect(403);
      await request(http()).post('/api/cart/items').set(h).send({ offerId: OFFER, quantity: 1 }).expect(403);
      await request(http()).patch(`/api/cart/items/${ITEM}`).set(h).send({ quantity: 1 }).expect(403);
      await request(http()).delete(`/api/cart/items/${ITEM}`).set(h).expect(403);
      await request(http()).delete('/api/cart').set(h).expect(403);
      await request(http()).post('/api/cart/merge').set(h).send({ guestItems: [] }).expect(403);

      for (const fn of Object.values(service)) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it('should accept a token holding BUYER among several roles', async () => {
      await request(http()).get('/api/cart').set({ 'x-test-roles': 'SELLER,BUYER' }).expect(200);
    });
  });

  describe('GET /cart', () => {
    it('should pass the token sub and Accept-Language and wrap the cart with ISO dates', async () => {
      const res = await request(http()).get('/api/cart').set(buyer).set('X-Test-Sub', OTHER).set('Accept-Language', 'th-TH').expect(200);

      expect(service.getCart).toHaveBeenCalledWith(OTHER, 'th-TH');
      expect(res.body.data.displayCurrency).toBe('THB');
      expect(res.body.data.updatedAt).toBe('2026-03-15T06:00:00.000Z');
      expect(res.body.data.items[0].effectivePrice).toMatchObject({ amount: '1.00', fxRate: '34.40000000', fxAsOf: '2026-03-15T06:00:00.000Z' });
      expect(res.body.data.groups[0].fxAsOf).toBe('2026-03-15T06:00:00.000Z');
      expect(typeof res.body.data.grandTotal.displayAmount).toBe('string');
    });

    it('should serialise a null fxAsOf as null', async () => {
      const v = view();
      v.itemSubtotal.fxAsOf = null;
      v.items[0]!.effectivePrice!.fxAsOf = null;
      v.items[1] = { ...v.items[0]!, id: 'x', effectivePrice: null, lineTotal: null };
      service.getCart.mockResolvedValue(v);

      const res = await request(http()).get('/api/cart').set(buyer).expect(200);

      expect(res.body.data.itemSubtotal.fxAsOf).toBeNull();
      expect(res.body.data.items[1].effectivePrice).toBeNull();
    });
  });

  describe('POST /cart/items', () => {
    it('should answer 201 with the updated cart, use the token sub and reject a userId in the body', async () => {
      const res = await request(http()).post('/api/cart/items').set(buyer).send({ offerId: OFFER, quantity: 2 }).expect(201);
      expect(service.addItem).toHaveBeenCalledWith(USER, OFFER, 2, undefined);
      expect(res.body.data.id).toBe('c');

      const rejected = await request(http()).post('/api/cart/items').set(buyer).send({ offerId: OFFER, quantity: 2, userId: 'x' }).expect(400);
      expect(rejected.body.errors[0].field).toBe('userId');
    });

    it.each([
      [{ offerId: OFFER, quantity: 0 }],
      [{ offerId: OFFER, quantity: -1 }],
      [{ offerId: OFFER, quantity: 1.5 }],
      [{ offerId: OFFER, quantity: '2' }],
      [{ offerId: OFFER, quantity: 100_001 }],
      [{ offerId: OFFER }],
      [{ offerId: 'nope', quantity: 1 }],
      [{ quantity: 1 }],
      [{ offerId: OFFER, quantity: 1, price: '1.00' }],
      [{ offerId: OFFER, quantity: 1, currency: 'USD' }],
    ])('should answer 400 for the invalid body %j', async (body) => {
      const res = await request(http()).post('/api/cart/items').set(buyer).send(body).expect(400);

      expect(res.body).toMatchObject({ statusCode: 400, error: 'BAD_REQUEST' });
      expect(service.addItem).not.toHaveBeenCalled();
    });

    it('should map OfferNotFoundError to 404 OFFER_NOT_FOUND and InsufficientStockError to 422 INSUFFICIENT_STOCK', async () => {
      service.addItem.mockRejectedValueOnce(new OfferNotFoundError(OFFER));
      const notFound = await request(http()).post('/api/cart/items').set(buyer).send({ offerId: OFFER, quantity: 1 }).expect(404);
      service.addItem.mockRejectedValueOnce(new InsufficientStockError(2));
      const stock = await request(http()).post('/api/cart/items').set(buyer).send({ offerId: OFFER, quantity: 1 }).expect(422);

      expect(notFound.body).toMatchObject({ statusCode: 404, error: 'OFFER_NOT_FOUND' });
      expect(stock.body).toMatchObject({ statusCode: 422, error: 'INSUFFICIENT_STOCK', message: 'Only 2 available.' });
    });
  });

  describe('PATCH /cart/items/:id', () => {
    it('should answer 200 with the updated cart', async () => {
      await request(http()).patch(`/api/cart/items/${ITEM}`).set(buyer).send({ quantity: 3 }).expect(200);

      expect(service.updateItemQuantity).toHaveBeenCalledWith(USER, ITEM, 3, undefined);
    });

    it.each([[{ quantity: 0 }], [{ quantity: 'a' }], [{}], [{ quantity: 1, offerId: OFFER }]])('should answer 400 for %j', async (body) => {
      await request(http()).patch(`/api/cart/items/${ITEM}`).set(buyer).send(body).expect(400);
    });

    it('should answer 404 and 422 from the service errors', async () => {
      service.updateItemQuantity.mockRejectedValueOnce(new CartItemNotFoundError(ITEM));
      const missing = await request(http()).patch(`/api/cart/items/${ITEM}`).set(buyer).send({ quantity: 1 }).expect(404);
      service.updateItemQuantity.mockRejectedValueOnce(new InsufficientStockError(1));
      await request(http()).patch(`/api/cart/items/${ITEM}`).set(buyer).send({ quantity: 9 }).expect(422);

      expect(missing.body).toMatchObject({ error: 'CART_ITEM_NOT_FOUND' });
    });
  });

  describe('DELETE', () => {
    it('should answer 204 with an empty body for an item and for the whole cart', async () => {
      const item = await request(http()).delete(`/api/cart/items/${ITEM}`).set(buyer).expect(204);
      const all = await request(http()).delete('/api/cart').set(buyer).expect(204);

      expect(item.text).toBe('');
      expect(all.text).toBe('');
      expect(service.removeItem).toHaveBeenCalledWith(USER, ITEM);
      expect(service.clearCart).toHaveBeenCalledWith(USER);
    });

    it("should answer 404 when the item is not the buyer's", async () => {
      service.removeItem.mockRejectedValue(new CartItemNotFoundError(ITEM));

      await request(http()).delete(`/api/cart/items/${ITEM}`).set(buyer).expect(404);
    });
  });

  describe('POST /cart/merge', () => {
    it('should answer 200 with the cart and the report', async () => {
      const report = { addedCount: 1, cappedItems: [{ offerId: OFFER, productTitle: 'P', requestedQty: 5, appliedQty: 3 }], skippedItems: [] };
      service.mergeGuestCart.mockResolvedValue({ cart: view(), mergeReport: report });

      const res = await request(http()).post('/api/cart/merge').set(buyer).send({ guestItems: [{ offerId: OFFER, quantity: 5 }] }).expect(200);

      expect(service.mergeGuestCart).toHaveBeenCalledWith(USER, [{ offerId: OFFER, quantity: 5 }], undefined);
      expect(res.body.data.mergeReport).toEqual(report);
      expect(res.body.data.cart.id).toBe('c');
    });

    it.each([
      [{}],
      [{ guestItems: 'x' }],
      [{ guestItems: [{ offerId: 'nope', quantity: 1 }] }],
      [{ guestItems: [{ offerId: OFFER, quantity: 0 }] }],
      [{ guestItems: [{ offerId: OFFER, quantity: 1.2 }] }],
      [{ guestItems: [{ offerId: OFFER, quantity: 1, price: '1' }] }],
      [{ guestItems: [], userId: 'x' }],
      [{ guestItems: Array.from({ length: 51 }, () => ({ offerId: OFFER, quantity: 1 })) }],
    ])('should answer 400 for an invalid body', async (body) => {
      await request(http()).post('/api/cart/merge').set(buyer).send(body).expect(400);
      expect(service.mergeGuestCart).not.toHaveBeenCalled();
    });

    it('should accept an empty list and exactly 50 items', async () => {
      service.mergeGuestCart.mockResolvedValue({ cart: view(), mergeReport: { addedCount: 0, cappedItems: [], skippedItems: [] } });

      await request(http()).post('/api/cart/merge').set(buyer).send({ guestItems: [] }).expect(200);
      await request(http()).post('/api/cart/merge').set(buyer).send({ guestItems: Array.from({ length: 50 }, () => ({ offerId: OFFER, quantity: 1 })) }).expect(200);
    });
  });
});
