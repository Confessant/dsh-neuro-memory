/**
 * Host half of the 经验定级台 bundle: real neuro-memory perception, grading, pre-call
 * reminders/restrictions, autonomous evolution and read-only console routes.
 *
 * This file is the source of the generated root index.js. Relative imports are therefore
 * written against the generated index.js location (./src/host/..., ./src/core/...).
 *
 * Host adapter wiring lives in ./src/host/runtime.js; pure sync logic lives in ./src/core/.
 */
import { applyRuntime } from './src/host/runtime.js'

export const name = 'neuro-memory'

/**
 * Cordis entry. Registers listeners, the dynamic system-prompt context, read-only webServer
 * routes, method tools and the autonomous sweep timer. All resources are disposed with the
 * plugin context. Hook failures are isolated and fail-open inside the runtime.
 */
export function apply(ctx, config = {}) {
  const runtime = applyRuntime(ctx, config && typeof config === 'object' ? config : {})
  return runtime
}

export { applyRuntime }
