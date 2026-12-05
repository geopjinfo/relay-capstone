/*
 * The builder page is a lazy route chunk. Loaded cold inside a test, its module graph takes about
 * half a second alone and more than findBy's 1 s window when the full suite shares one transform
 * server, so a file's first builder test could time out (REQ-319 data picker). Loading it here,
 * before any test runs, makes the route's lazy import a module cache hit: the Suspense path still
 * runs, and each test times only the page itself.
 */
await import('../../src/builder/builder-page.js');

export {};
