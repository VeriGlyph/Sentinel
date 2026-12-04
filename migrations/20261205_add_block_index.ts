import type { Knex } from 'knex';

// Position of the transaction inside its block. Chain order is (block_height, block_index). Null until known.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('certificates', (table) => {
    table.integer('block_index').nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('certificates', (table) => {
    table.dropColumn('block_index');
  });
}
