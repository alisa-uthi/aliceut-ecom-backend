import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateInventoryTables0008 implements MigrationInterface {
  name = '0008_create_inventory_tables_1790000000008';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0008_create_inventory_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0008_create_inventory_tables.down.sql'));
  }
}
