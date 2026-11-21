import { Module } from '@nestjs/common';

import { ProcessedEventTypeOrmStore } from './idempotency/processed-event.typeorm-store';
import { PROCESSED_EVENT_STORE } from './idempotency/processed-event.types';
import { OutboxRelayTypeOrmStore } from './outbox/outbox-relay.typeorm-store';
import { OUTBOX_RELAY_STORE } from './outbox/outbox-relay.types';
import { OutboxService } from './outbox/outbox.service';
import { OUTBOX_SERVICE } from './outbox/outbox.types';

/**
 * Needs a TypeORM `DataSource` in the application (TypeOrmModule.forRoot is global); the module
 * owns no connection itself, so `api` and `workers` each bring their own.
 */
@Module({
  providers: [
    { provide: OUTBOX_SERVICE, useClass: OutboxService },
    { provide: PROCESSED_EVENT_STORE, useClass: ProcessedEventTypeOrmStore },
    { provide: OUTBOX_RELAY_STORE, useClass: OutboxRelayTypeOrmStore },
  ],
  exports: [OUTBOX_SERVICE, PROCESSED_EVENT_STORE, OUTBOX_RELAY_STORE],
})
export class PlatformModule {}
