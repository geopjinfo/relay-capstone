import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// jsdom has no scrolling; the router scrolls a new page to the top (REQ-243).
window.scrollTo = () => undefined;

// Vitest runs without globals here, so Testing Library can't register its own cleanup.
afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.location.hash = '';
});
