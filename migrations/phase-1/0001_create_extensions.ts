import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateExtensions0001 implements MigrationInterface {
  name = '0001_create_extensions_1790000000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0001_create_extensions.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0001_create_extensions.down.sql'));
  }
}
