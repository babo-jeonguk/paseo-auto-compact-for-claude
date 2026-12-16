// Starts the focused lifecycle tool: loads TypeScript the project's one way
// (tests/support/loader.mjs) first, then the tool itself (lifecycle.main.mjs), so
// how the product modules it imports import each other never decides whether
// it starts, however it is started.
import '../support/loader.mjs';
await import('./lifecycle.main.mjs');
