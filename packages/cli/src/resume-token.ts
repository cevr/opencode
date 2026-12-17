// The pane's OSC 7577 program resume token, taken out of process.env at startup so no child the client starts inherits
// it (the service, shells, session environments). TUI plugins run in this process and the TUI alone still needs it
// (mods/rex reports the resume command), so the CLI keeps it here and hands it to the TUI's plugin context.

let token: string | undefined

export function takeResumeToken(): void {
  token = process.env.OSC7577_TOKEN
  delete process.env.OSC7577_TOKEN
}

export function resumeToken(): string | undefined {
  return token
}
