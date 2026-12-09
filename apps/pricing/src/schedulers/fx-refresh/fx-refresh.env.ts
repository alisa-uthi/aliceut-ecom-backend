import { CronTime, validateCronExpression } from 'cron';
import * as Joi from 'joi';

import { pricingBaseEnvSchema } from '../../config/env.validation';

/** A cron expression the scheduler will accept (UTC); the message names the variable so a typo is found at boot. */
const cronExpression = Joi.string().custom((value: string, helpers) => {
  const result = validateCronExpression(value);
  if (!result.valid) return helpers.error('any.invalid');
  // Reuse the library to find the next two fire times: a gap under a minute is a typo, not a schedule.
  const [first, second] = new CronTime(value, 'UTC').sendAt(2);
  if (first === undefined || second === undefined || second.toMillis() - first.toMillis() < 60_000) return helpers.error('any.invalid');
  return value;
});

/** https only; a plain-http localhost stub is accepted in development and test (local provider stubs). */
const providerUrl = Joi.string()
  .uri({ scheme: ['http', 'https'] })
  .custom((value: string, helpers) => {
    const url = new URL(value);
    if (url.protocol === 'https:') return value;
    const ancestors = helpers.state.ancestors as Array<Record<string, unknown> | undefined>;
    const env = ancestors[0]?.['NODE_ENV'];
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return (env === 'development' || env === 'test') && local ? value : helpers.error('any.invalid');
  });

/**
 * The fx-refresh entry validates only what it reads: the shared pricing base, its port, and the FX_* keys.
 * No Kafka, Mongo, Elasticsearch, SMTP or relay variable is required here.
 */
export const fxRefreshEnvSchema = Joi.object({
  ...pricingBaseEnvSchema({ serviceName: 'aliceut-pricing-fx-refresh' }),
  PORT_PRICING_FX_REFRESH: Joi.number().port().default(3002),
  // FX rate refresh (US-P-19): hourly by default, UTC. The provider is keyless; a compatible one is an env change.
  FX_RATE_REFRESH_CRON: cronExpression.default('0 * * * *'),
  FX_PROVIDER_URL: providerUrl.default('https://open.er-api.com/v6/latest/USD'),
  FX_PROVIDER_TIMEOUT_MS: Joi.number().integer().min(1000).max(60000).default(10000),
  // Whole hours, the same schema as the api's value.
  FX_STALE_AFTER_HOURS: Joi.number().integer().min(1).default(36),
  // A provider update moving a stored USD rate by more than this factor (1.5 = 50%) is rejected whole.
  FX_MAX_MOVE_FACTOR: Joi.number().greater(1).default(1.5),
  // Run one refresh right after start-up when the stored rates are missing or older than an hour.
  FX_RATE_REFRESH_ON_START: Joi.boolean().default(true),
});

/** Every variable that has no default and is required by the fx-refresh entry. */
export const FX_REFRESH_REQUIRED_VARS = ['NODE_ENV', 'DATABASE_URL'] as const;
