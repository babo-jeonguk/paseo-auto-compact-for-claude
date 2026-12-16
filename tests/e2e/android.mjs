// Starts the Android app E2E: loads TypeScript the project's one way
// (tests/support/loader.mjs) first, then the tool itself (android.main.mjs), so
// how the product modules it imports import each other never decides whether it
// starts, however it is started.
import '../support/loader.mjs';
await import('./android.main.mjs');
