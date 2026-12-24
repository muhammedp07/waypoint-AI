// Demo-only wrapper (DEMO_FAIL_TOOL=<tool name>): the first 2 executions of that tool throw,
// so the failure outlasts the planner's single internal retry and reaches the model, which
// must recover. Never enable in production.
import { ProviderError } from '../errors.js';

export const DEMO_FAIL_TIMES = 2;

export function withDemoFailure(tools, toolName, { times = DEMO_FAIL_TIMES } = {}) {
  const tool = tools.get(toolName);
  if (!tool) return tools;
  let failuresLeft = times;
  const wrapped = new Map(tools);
  wrapped.set(toolName, {
    ...tool,
    async run(...args) {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        const err = new ProviderError('Simulated outage (demo)', { status: 503, code: 'PROVIDER_UNAVAILABLE' });
        err.demo = true;
        throw err;
      }
      return tool.run(...args);
    },
  });
  return wrapped;
}
