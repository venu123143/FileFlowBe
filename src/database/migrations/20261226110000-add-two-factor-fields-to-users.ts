import type { QueryInterface } from 'sequelize';

export async function up(queryInterface: QueryInterface) {
  await queryInterface.sequelize.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS two_factor_secret TEXT NULL,
      ADD COLUMN IF NOT EXISTS two_factor_backup_codes JSONB NULL,
      ADD COLUMN IF NOT EXISTS two_factor_verified_at TIMESTAMP WITH TIME ZONE NULL;
  `);
}

export async function down(queryInterface: QueryInterface) {
  await queryInterface.sequelize.query(`
    ALTER TABLE users
      DROP COLUMN IF EXISTS two_factor_secret,
      DROP COLUMN IF EXISTS two_factor_backup_codes,
      DROP COLUMN IF EXISTS two_factor_verified_at;
  `);
}
