import { statSync } from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { localSource, realSourceURL } from "./source.js"
import { linkedPackageSource, missingPackageTarget, workspaceRoot } from "./source.package.js"
import { Host } from "./host.js"

let generation = Date.now()

export async function prepareSource(entrypoint: string, track: (file: string, directory?: boolean) => void) {
  const version = String(++generation)
  // Resolve from disk so a retargeted symlink bypasses Node's cached ESM realpath lookup.
  const entry = realSourceURL(new URL(entrypoint))
  const workspace = workspaceRoot(fileURLToPath(entry))
  const fresh = (specifier: string | URL) => {
    const url = new URL(specifier)
    url.searchParams.set("__opencode_reload", version)
    return url.href
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!context.parentURL || new URL(context.parentURL).searchParams.get("__opencode_reload") !== version)
        return nextResolve(specifier, context)
      const local =
        specifier.startsWith("./") || specifier.startsWith("../")
          ? new URL(specifier, context.parentURL)
          : localSource(specifier, path.dirname(fileURLToPath(context.parentURL)))
      // A file reached through node_modules is a package. It joins this
      // generation only when it is a package of the plugin's own workspace
      // (see linkedPackageSource); installed packages keep one instance.
      const linked = (resolved: ReturnType<typeof nextResolve>) => {
        if (!resolved.url.startsWith("file:")) return resolved
        const source = linkedPackageSource(fileURLToPath(resolved.url), workspace)
        if (!source) return resolved
        track(source)
        return { ...resolved, url: fresh(resolved.url) }
      }
      if (!local) {
        try {
          return linked(nextResolve(specifier, context))
        } catch (error) {
          const target = missingPackageTarget(specifier, fileURLToPath(context.parentURL))
          if (target) track(target, true)
          throw error
        }
      }
      const requested = fileURLToPath(local)
      if (requested.split(path.sep).includes("node_modules")) return linked(nextResolve(specifier, context))
      // Resolve existing symlinks from disk so retargeted links bypass Node's
      // cached ESM realpath lookup; CJS require expects a path, not a file URL.
      const target = realSourceURL(local)
      const next =
        target === local ? specifier : context.conditions.includes("require") ? fileURLToPath(target) : target.href
      const resolved = (() => {
        try {
          return nextResolve(next, context)
        } catch (error) {
          track(path.dirname(requested), true)
          throw error
        }
      })()
      if (!resolved.url.startsWith("file:")) return resolved
      const file = fileURLToPath(resolved.url)
      if (file.split(path.sep).includes("node_modules")) return resolved
      if (target !== local) track(requested, statSync(fileURLToPath(target), { throwIfNoEntry: false })?.isDirectory())
      track(file)
      return { ...resolved, url: fresh(resolved.url) }
    },
  })
  track(fileURLToPath(entry))
  const specifier = fresh(entry)
  return { version: specifier, load: () => Host.load(specifier), dispose: () => hook.deregister() }
}
