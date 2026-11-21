// TEMPORARY mock-trace: delete with apps/api/src/mock/ (see README.md in this folder).
import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post } from '@nestjs/common';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

import { SkipJwtAuth } from '@lib/shared';

import { MockService } from './mock.service';

export class MockOrderDto {
  @IsInt()
  @Min(1)
  postId!: number;

  @IsInt()
  @Min(1)
  @Max(100)
  quantity!: number;

  /** Present only to show log masking: it must never appear in a log line. */
  @IsOptional()
  @IsString()
  password?: string | undefined;
}

/** All routes are PUBLIC; the global JwtAuthGuard does not exist yet, @SkipJwtAuth documents the intent. */
@SkipJwtAuth()
@Controller('mock')
export class MockController {
  constructor(private readonly mock: MockService) {}

  @Get('posts')
  async posts(): Promise<{ data: Awaited<ReturnType<MockService['listPosts']>> }> {
    return { data: await this.mock.listPosts() };
  }

  @Get('posts/:id')
  async post(@Param('id', ParseIntPipe) id: number): Promise<{ data: Awaited<ReturnType<MockService['getPost']>> }> {
    return { data: await this.mock.getPost(id) };
  }

  @Post('orders')
  @HttpCode(201)
  async order(@Body() dto: MockOrderDto): Promise<{ data: Awaited<ReturnType<MockService['placeOrder']>> }> {
    return { data: await this.mock.placeOrder(dto.postId, dto.quantity) };
  }

  @Get('fail')
  fail(): Promise<never> {
    return this.mock.failDownstream();
  }

  @Get('boom')
  boom(): never {
    return this.mock.boom();
  }
}
