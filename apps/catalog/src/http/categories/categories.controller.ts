import { Controller, Get, Header, Param } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation } from '@nestjs/swagger';

import { ApiModuleTag, ErrorEnvelopeDto, SkipJwtAuth } from '@lib/shared';

import { CATEGORY_CACHE_TTL_MS, CategoriesService } from './categories.service';
import { CategoryListResponseDto, CategoryResponseDto } from './dto/category.dto';

const CATEGORY_CACHE_CONTROL = `public, max-age=${String(CATEGORY_CACHE_TTL_MS / 1000)}`;

/** api-design/catalog.md. Both routes are PUBLIC. */
@ApiModuleTag('Catalog')
@Controller('catalog/categories')
export class CategoriesController {
  constructor(private readonly categories: CategoriesService) {}

  @Get()
  @Header('Cache-Control', CATEGORY_CACHE_CONTROL)
  @SkipJwtAuth()
  @ApiOperation({ summary: 'List categories', description: 'PUBLIC. The full category tree, nested. No pagination: the taxonomy is bounded.' })
  @ApiOkResponse({ type: CategoryListResponseDto })
  async listCategories(): Promise<CategoryListResponseDto> {
    return { data: await this.categories.getCategories() };
  }

  @Get(':categoryId')
  @Header('Cache-Control', CATEGORY_CACHE_CONTROL)
  @SkipJwtAuth()
  @ApiOperation({ summary: 'Get a category', description: 'PUBLIC. One category with its direct children.' })
  @ApiOkResponse({ type: CategoryResponseDto })
  @ApiNotFoundResponse({ type: ErrorEnvelopeDto, description: 'The category does not exist' })
  async getCategory(@Param('categoryId') categoryId: string): Promise<CategoryResponseDto> {
    return { data: await this.categories.getCategoryById(categoryId) };
  }
}
