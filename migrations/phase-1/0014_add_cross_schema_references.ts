import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class AddCrossSchemaReferences0014 implements MigrationInterface {
  name = '0014_add_cross_schema_references_1790000000014';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0014_add_cross_schema_references.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0014_add_cross_schema_references.down.sql'));
  }
}
