import type { Knex } from 'knex';

// knex writes `table.enum` on Postgres as a text column with a CHECK constraint named <table>_<column>_check.
// This widens it by one value; no row changes.
export async function up(knex: Knex): Promise<void> {
  await knex.raw('ALTER TABLE certificates DROP CONSTRAINT IF EXISTS certificates_status_check');
  await knex.raw(
    "ALTER TABLE certificates ADD CONSTRAINT certificates_status_check CHECK (status IN ('valid', 'invalid', 'unparsed', 'rolled_back'))"
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex('certificates').where({ status: 'rolled_back' }).update({ status: 'invalid' });
  await knex.raw('ALTER TABLE certificates DROP CONSTRAINT IF EXISTS certificates_status_check');
  await knex.raw(
    "ALTER TABLE certificates ADD CONSTRAINT certificates_status_check CHECK (status IN ('valid', 'invalid', 'unparsed'))"
  );
}
