import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class AddRefreshSessionUserActiveIndex0016 implements MigrationInterface {
  name = '0016_add_refresh_session_user_active_index_1790000000016';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0016_add_refresh_session_user_active_index.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0016_add_refresh_session_user_active_index.down.sql'));
  }
}
