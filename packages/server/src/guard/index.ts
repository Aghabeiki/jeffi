// Public surface of the guard module: what code outside it imports. Everything else is imported from its own file.
export { type Guard } from "./types.ts";
export { createGuard, classifyToolCall, defaultGuardSettings } from "./guard.ts";
export { classifyCommand } from "./classify.ts";
export { shRefusal } from "./sh-dialect.ts";
export { classifyPath, type ProtectedPath } from "./paths.ts";
export { defaultPolicy, defaultPolicyDoc, PolicyError, POLICY_LIMITS } from "./policy.ts";
export { normalizePolicyDoc } from "./policy-doc.ts";
