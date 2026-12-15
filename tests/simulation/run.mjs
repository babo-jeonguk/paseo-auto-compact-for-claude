// Starts the native simulation: loads TypeScript the project's one way
// (tests/support/loader.mjs) first, then the tool itself (run.main.mjs), so how
// the product modules it imports import each other never decides whether it
// starts, however it is started.
import '../support/loader.mjs';
await import('./run.main.mjs');
