// Kafka consumer entry point (`@lib/platform/consumer`). Kept off the main barrel so apps that consume nothing (api, the
// relay, the schedulers) never load the schema registry client or the kafkajs consumer. Mirrors `@lib/platform/relay`.
// Host contract: see the KafkaConsumerModule doc comment.
export { KafkaConsumerModule } from './src/consumer/kafka-consumer.module';
export type { ConsumerHandler, KafkaConsumerModuleOptions } from './src/consumer/kafka-consumer.module';
export { ConsumerMetricsModule } from './src/consumer/consumer-metrics.module';
export { GroupConsumersService } from './src/consumer/group-consumers.service';
export { GROUP_CONSUMERS } from './src/consumer/consumers.tokens';
