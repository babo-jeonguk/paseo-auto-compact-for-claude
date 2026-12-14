// The units every duration and token count in product code is written in, so
// a value reads as `10 * SECOND_MS` instead of a bare number of milliseconds.
// This is the one module where their literals appear; lint rejects them
// elsewhere in product code (CODING_STANDARDS.md "Named timings"). The
// observer's Mod source and the shared modules it embeds cannot import, so
// they keep named `_MS` constants of their own.
export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

// The token counts the screens abbreviate as "k" and "m".
export const TOKENS_PER_K = 1000;
export const TOKENS_PER_M = 1000 * TOKENS_PER_K;
