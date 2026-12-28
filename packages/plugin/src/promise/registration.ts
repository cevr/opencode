import type { SessionSearchIndexing, SessionSearchOptions } from "../search-index.js"

export interface Registration {
  readonly dispose: () => Promise<void>
}

/** An `experimental.search.index` hook takes {@link SessionSearchOptions}; the others ignore those. */
export interface ModelHookOptions extends SessionSearchOptions {
  /** Limits the hook to one provider. Unscoped hooks apply to every provider. */
  readonly providerID?: string
}

export type Hooks<Spec> = <Name extends keyof Spec>(
  name: Name,
  callback: (input: Spec[Name]) => Promise<void> | void,
) => Promise<Registration>

export type ModelHooks<Spec> = <Name extends keyof Spec>(
  name: Name,
  callback: (input: Spec[Name]) => Promise<void> | void,
  options?: Spec[Name] extends { readonly model: unknown } | SessionSearchIndexing ? ModelHookOptions : never,
) => Promise<Registration>

export type Transform<Input> = (callback: (input: Input) => void) => Promise<Registration>
