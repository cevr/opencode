import { leaksCredentials } from "./fixture/credentials"
import { useScratchHome } from "./fixture/scratch-home"

// Direct `bun test` invocations bypass `packages/core/script/test.ts`: useScratchHome isolates the home, XDG and
// temporary roots before any module reads them (it does nothing when script/test.ts already did).
useScratchHome()
// Provider credentials and settings in the developer's environment stay out of every test.
for (const name of Object.keys(process.env).filter(leaksCredentials)) delete process.env[name]
// A developer's feature flags would change what the tests run.
delete process.env.OPENCODE_FLAGS
process.env.OPENCODE_DB = ":memory:"
process.env.NPM_CONFIG_AUDIT = "false"
// Git Bash exports SHELL=/usr/bin/bash. Windows tests expect the platform default shell, PowerShell.
if (process.platform === "win32") delete process.env.SHELL
