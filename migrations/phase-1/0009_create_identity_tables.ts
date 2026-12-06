import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateIdentityTables0009 implements MigrationInterface {
  name = '0009_create_identity_tables_1790000000009';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0009_create_identity_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0009_create_identity_tables.down.sql'));
  }
}
