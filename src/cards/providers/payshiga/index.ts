// src/cards/providers/payshiga/index.ts
//
// The only thing outside this folder that should ever be imported from it.
// Nothing above needs client.ts, mapper.ts or events.ts, and keeping them
// unexported is what stops a Payshiga field name reaching a service by the
// ordinary route of someone importing a helper that looked useful.
export { payshigaAdapter } from './adapter';