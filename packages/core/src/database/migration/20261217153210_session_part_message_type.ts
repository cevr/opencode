import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261217153210_session_part_message_type",
  statements: [
    `CREATE INDEX \`session_part_message_type_ordinal_idx\` ON \`session_part\` (\`message_id\`,\`type\`,\`ordinal\`);`,
  ],
}

export default migration
