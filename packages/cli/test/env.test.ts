import { expect, test } from "bun:test"
import { Env } from "../src/env"
import { resumeToken, takeResumeToken } from "../src/resume-token"

test("session environment omits server credentials", () => {
  const previousPassword = process.env.OPENCODE_PASSWORD
  const previousLegacyPassword = process.env.OPENCODE_SERVER_PASSWORD
  const previousValue = process.env.OPENCODE_SESSION_ENV_TEST
  process.env.OPENCODE_PASSWORD = "password"
  process.env.OPENCODE_SERVER_PASSWORD = "legacy"
  process.env.OPENCODE_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousPassword === undefined) delete process.env.OPENCODE_PASSWORD
  else process.env.OPENCODE_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
  else process.env.OPENCODE_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.OPENCODE_SESSION_ENV_TEST
  else process.env.OPENCODE_SESSION_ENV_TEST = previousValue

  expect(environment.OPENCODE_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_SERVER_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_SESSION_ENV_TEST).toBe("included")
})

test("takes the OSC 7577 resume token out of every child's environment and keeps it for the TUI's plugins", () => {
  const previous = process.env.OSC7577_TOKEN
  process.env.OSC7577_TOKEN = "resume-token-test"
  try {
    expect(resumeToken()).toBeUndefined()
    takeResumeToken()
    expect(process.env.OSC7577_TOKEN).toBeUndefined()
    expect(Env.session().OSC7577_TOKEN).toBeUndefined()
    expect(resumeToken()).toBe("resume-token-test")
  } finally {
    if (previous === undefined) delete process.env.OSC7577_TOKEN
    else process.env.OSC7577_TOKEN = previous
  }
})
