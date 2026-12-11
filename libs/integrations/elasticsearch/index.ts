// Generic Elasticsearch transport (`@lib/integrations/elasticsearch`): HTTP client, index admin and the indexing-error
// wrapper. Product-specific queries and scripts live in the search app, on top of this.
export { ElasticsearchClient, esErrorType, isSuccess } from './elasticsearch-client';
export { ElasticsearchHttp, indexingErrorFor } from './elasticsearch-http';
export type { EsResponse } from './elasticsearch-http';
export { HttpIndexAdmin } from './elasticsearch-index-admin';
export type { FetchLike } from './elasticsearch-index-admin';
export { OutboundHttpError } from '../_http/outbound-http-error';
