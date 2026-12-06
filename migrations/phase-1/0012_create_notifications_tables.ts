import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateNotificationsTables0012 implements MigrationInterface {
  name = '0012_create_notifications_tables_1790000000012';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0012_create_notifications_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0012_create_notifications_tables.down.sql'));
  }
}
