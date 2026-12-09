// src/cards/providers/kora/index.ts
//
// The only thing outside this folder that should be imported from it.
// client.ts, mapper.ts and events.ts stay private — keeping them unexported
// is what stops a Kora field name reaching a service by the ordinary route
// of somebody importing a helper that looked useful.
export { koraAdapter } from './adapter';