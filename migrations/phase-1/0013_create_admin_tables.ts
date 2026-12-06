import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateAdminTables0013 implements MigrationInterface {
  name = '0013_create_admin_tables_1790000000013';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0013_create_admin_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0013_create_admin_tables.down.sql'));
  }
}
