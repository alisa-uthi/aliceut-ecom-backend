// TEST SUPPORT ONLY (@identity/http/testing). Production code in apps/api/src must not import this file (eslint enforces it);
// apps/api/test may. It lets an integration test drive the REAL passport strategy objects with their network calls replaced.
export { createPassportStrategy } from './auth/oauth-strategies';
export type { OAuthStrategyFactory, OAuthStrategyLike } from './auth/oauth.service';
