import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreatePlatformTables0003 implements MigrationInterface {
  name = '0003_create_platform_tables_1790000000003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0003_create_platform_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0003_create_platform_tables.down.sql'));
  }
}
