import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateCatalogTables0006 implements MigrationInterface {
  name = '0006_create_catalog_tables_1790000000006';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0006_create_catalog_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0006_create_catalog_tables.down.sql'));
  }
}
