import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class AddRetentionCleanupIndexes0015 implements MigrationInterface {
  name = '0015_add_retention_cleanup_indexes_1790000000015';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0015_add_retention_cleanup_indexes.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0015_add_retention_cleanup_indexes.down.sql'));
  }
}
