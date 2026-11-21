// TEMPORARY mock-trace: delete with apps/api/src/mock/ (see README.md in this folder).
import { Module } from '@nestjs/common';

import { HttpLoggingModule } from '@lib/shared';

import { MockController } from './mock.controller';
import { MockService } from './mock.service';

@Module({
  imports: [HttpLoggingModule.register({ timeout: 8000 })],
  controllers: [MockController],
  providers: [MockService],
})
export class MockModule {}
