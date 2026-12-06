import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateCartTables0010 implements MigrationInterface {
  name = '0010_create_cart_tables_1790000000010';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0010_create_cart_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0010_create_cart_tables.down.sql'));
  }
}
