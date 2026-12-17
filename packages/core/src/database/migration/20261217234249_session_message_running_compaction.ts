import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261217234249_session_message_running_compaction",
  statements: [
    `CREATE INDEX \`session_message_session_running_compaction_idx\` ON \`session_message\` (\`session_id\`,\`type\`,\`seq\`) WHERE "session_message"."type" = 'compaction' AND json_valid("session_message"."data") AND json_extract("session_message"."data", '$.status') = 'running';`,
  ],
}

export default migration
