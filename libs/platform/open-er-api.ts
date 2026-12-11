// open.er-api.com FX provider entry point (`@lib/platform/open-er-api`). Kept off the main barrel because it loads
// `@nestjs/axios`: only the process that fetches FX rates imports it.
export { OpenErApiProvider, OPEN_ER_API_OPTIONS, OPEN_ER_API_PROVIDER } from './src/outbound/open-er-api/open-er-api.provider';
export type { OpenErApiOptions } from './src/outbound/open-er-api/open-er-api.provider';
