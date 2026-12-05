import type { Knex } from 'knex';

// Small key/value table for facts about the database as a whole. `rules_version` is the version of the validation
// rules whose verdicts the stored rows carry; startup judges every scope again when the code's version is higher.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('sentinel_state', (table) => {
    table.string('name').primary();
    table.text('value').notNullable();
    table.timestamp('updated_at').defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('sentinel_state');
}
