import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportConsoleError } from '../app/error-reporting.js';

/**
 * Keeps an optional section's failure inside it: a lazy chunk that won't load or a view that
 * throws shows one line in its place, and the rest of the page stays usable (REQ-249).
 */
export class SectionBoundary extends Component<
  { children: ReactNode; fallback: string },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('console section failed to render', error, info.componentStack);
    reportConsoleError('section', error);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <p className="m-0 text-sm text-fg-muted">{this.props.fallback}</p>;
  }
}
