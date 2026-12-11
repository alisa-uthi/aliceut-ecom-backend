import { ApiProperty } from '@nestjs/swagger';

export class CategoryChildDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  parentId!: string | null;

  @ApiProperty({ example: 'Electronics' })
  name!: string;

  @ApiProperty({ example: 'electronics' })
  slug!: string;
}

export class CategoryNodeDto extends CategoryChildDto {
  @ApiProperty({ type: () => [CategoryNodeDto], description: 'Nested children; empty for a leaf' })
  children!: CategoryNodeDto[];
}

export class CategoryListResponseDto {
  @ApiProperty({ type: [CategoryNodeDto], description: 'The full category tree: root categories first, children nested. No pagination.' })
  data!: CategoryNodeDto[];
}

export class CategoryDetailDto extends CategoryChildDto {
  @ApiProperty({ type: [CategoryChildDto], description: 'Direct children only' })
  children!: CategoryChildDto[];
}

export class CategoryResponseDto {
  @ApiProperty({ type: CategoryDetailDto })
  data!: CategoryDetailDto;
}
