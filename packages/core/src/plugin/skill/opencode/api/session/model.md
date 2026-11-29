# session/model

## POST /api/session/{sessionID}/model

Change the model the session uses from its next model call on.

Body:
- `model: Model.Ref`
- `origin?: "explicit" | "default"` Explicit for a pick, default for the client's implicit selection. If omitted, an unchanged ref keeps its origin and a changed ref is explicit.

Returns: nothing

## Types

- `Model.Ref`: `{ id: string; providerID: string; variant?: string }`
