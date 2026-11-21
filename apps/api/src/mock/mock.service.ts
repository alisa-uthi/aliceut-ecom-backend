// TEMPORARY mock-trace: delete with apps/api/src/mock/ (see README.md in this folder).
import { HttpService } from '@nestjs/axios';
import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { isAxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';

import { Money } from '@lib/shared';

import { JSON_PLACEHOLDER, MOCK_CURRENCY, MOCK_ORDER_ID, MOCK_POSTS, MOCK_UNIT_PRICE, type MockOrder, type MockPost } from './mock-data';

interface RemotePost {
  id: number;
  userId?: number;
  title: string;
}

interface RemoteUser {
  id: number;
  name: string;
  email: string;
}

/**
 * Hardcoded data plus a few real downstream calls through HttpLoggingModule, so one request
 * produces: inbound request line, domain lines, outgoing request, outgoing response, response line.
 * Domain log lines follow observability.md 2: ONE object, `message` plus `context`.
 */
@Injectable()
export class MockService {
  private readonly logger = new Logger(MockService.name);

  constructor(private readonly http: HttpService) {}

  async listPosts(): Promise<{ hardcoded: readonly MockPost[]; remote: RemotePost[] }> {
    this.logger.log({ message: 'Listing posts', context: { hardcodedCount: MOCK_POSTS.length } });
    const { data } = await firstValueFrom(this.http.get<RemotePost[]>(`${JSON_PLACEHOLDER}/posts`, { params: { _limit: 3 } }));
    this.logger.log({ message: 'Posts merged', context: { remoteCount: data.length } });
    return { hardcoded: MOCK_POSTS, remote: data };
  }

  async getPost(id: number): Promise<{ hardcoded: MockPost | null; post: RemotePost; author: RemoteUser }> {
    this.logger.log({ message: 'Loading post', context: { postId: id } });
    const post = (await firstValueFrom(this.http.get<RemotePost>(`${JSON_PLACEHOLDER}/posts/${id}`))).data;
    // Sequential on purpose: the author call depends on the post, so the trace shows two hops in order.
    const author = (await firstValueFrom(this.http.get<RemoteUser>(`${JSON_PLACEHOLDER}/users/${post.userId ?? 1}`))).data;
    this.logger.log({ message: 'Post and author merged', context: { postId: id, authorId: author.id } });
    return { hardcoded: MOCK_POSTS.find((p) => p.id === id) ?? null, post, author };
  }

  async placeOrder(postId: number, quantity: number): Promise<MockOrder> {
    this.logger.log({ message: 'Placing mock order', context: { postId, quantity } });
    const total = Money.of(MOCK_UNIT_PRICE, MOCK_CURRENCY).multiply(String(quantity));
    // A pretend downstream "payment" call: jsonplaceholder echoes the POST body back.
    await firstValueFrom(
      this.http.post(`${JSON_PLACEHOLDER}/posts`, { title: 'payment', orderId: MOCK_ORDER_ID, amount: total.toWire(2), currency: MOCK_CURRENCY }),
    );
    const order: MockOrder = {
      orderId: MOCK_ORDER_ID,
      postId,
      quantity,
      totalAmount: total.toWire(2),
      currency: MOCK_CURRENCY,
      status: 'PLACED',
    };
    this.logger.log({
      message: 'Mock order placed',
      context: { orderId: order.orderId, totalAmount: order.totalAmount, currency: order.currency },
    });
    return order;
  }

  /** Calls a URL that 404s downstream and turns it into a 502, the way a real dependency failure would surface. */
  async failDownstream(): Promise<never> {
    this.logger.log({ message: 'Calling a dependency that will fail', context: { target: 'does-not-exist' } });
    try {
      await firstValueFrom(this.http.get(`${JSON_PLACEHOLDER}/does-not-exist`));
    } catch (error) {
      const status = isAxiosError(error) ? error.response?.status : undefined;
      this.logger.warn({ message: 'Downstream call failed', context: { downstreamStatus: status } });
      throw new BadGatewayException('A downstream service failed.');
    }
    throw new BadGatewayException('A downstream service failed.');
  }

  boom(): never {
    this.logger.log({ message: 'About to throw an unexpected error', context: { route: 'mock/boom' } });
    throw new Error('mock boom: unexpected failure for the 500 path');
  }
}
