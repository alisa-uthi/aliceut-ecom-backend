import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MigrationInterface, QueryRunner } from 'typeorm';

const sql = (file: string): string => readFileSync(join(__dirname, file), 'utf8');

export class CreateOrdersTables0011 implements MigrationInterface {
  name = '0011_create_orders_tables_1790000000011';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0011_create_orders_tables.up.sql'));
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(sql('0011_create_orders_tables.down.sql'));
  }
}
