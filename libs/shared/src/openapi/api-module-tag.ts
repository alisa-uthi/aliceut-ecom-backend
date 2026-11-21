import { applyDecorators } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';

/** The OpenAPI tag list of api-conventions "OpenAPI Tags": one per module, the `<Module>` of an operationId. */
export const OPENAPI_TAGS = [
  'Identity',
  'Auth',
  'Profile',
  'Catalog',
  'Pricing',
  'Search',
  'Cart',
  'Orders',
  'Seller',
  'Admin',
  'Notifications',
  'Platform',
] as const;

export type OpenApiTag = (typeof OPENAPI_TAGS)[number];

const moduleByController = new Map<string, OpenApiTag>();

/**
 * Tags a controller with its module (`@ApiTags`) and records it so `buildOperationId` can name
 * every route `<Module>_<verb><Resource>` (api-conventions Naming; module-architecture 8).
 */
export function ApiModuleTag(tag: OpenApiTag): ClassDecorator {
  return (target) => {
    moduleByController.set(target.name, tag);
    applyDecorators(ApiTags(tag))(target);
  };
}

/**
 * `operationIdFactory` for SwaggerModule. The method name is the `<verb><Resource>` half, so a
 * controller method is named `getHealth`, `register`, `placeOrder`. A controller with no
 * `@ApiModuleTag` fails generation loudly: an unnamed module would silently change a generated
 * client method name.
 */
export function buildOperationId(controllerKey: string, methodKey: string): string {
  const module = moduleByController.get(controllerKey);
  if (module === undefined) {
    throw new Error(`Controller ${controllerKey} has no @ApiModuleTag(...); every controller needs its module tag.`);
  }
  return `${module}_${methodKey}`;
}
