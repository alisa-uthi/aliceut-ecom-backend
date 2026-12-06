import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateSellerTables0007 implements MigrationInterface {
  name = '0007_create_seller_tables_1790000000007';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0007_create_seller_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0007_create_seller_tables.down.sql'));
  }
}
