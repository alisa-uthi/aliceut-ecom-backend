import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateSchemas0002 implements MigrationInterface {
  name = '0002_create_schemas_1790000000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0002_create_schemas.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0002_create_schemas.down.sql'));
  }
}
