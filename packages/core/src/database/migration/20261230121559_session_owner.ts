import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261230121559_session_owner",
  statements: [`ALTER TABLE \`session_v2\` ADD \`owner\` text;`],
}

export default migration
