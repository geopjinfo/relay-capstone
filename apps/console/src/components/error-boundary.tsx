import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportConsoleError } from '../app/error-reporting.js';

interface State {
  failed: boolean;
}

/** One per page: a render error shows a reload offer instead of a blank console (REQ-049). */
export class PageErrorBoundary extends Component<
  { children: ReactNode; onReload?: () => void },
  State
> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  // The browser console, and Sentry through the api when it is on (REQ-474, SAD 5.7).
  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('console page failed to render', error, info.componentStack);
    reportConsoleError('page', error);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const reload =
      this.props.onReload ??
      (() => {
        window.location.reload();
      });
    return (
      <div role="alert">
        <p>This page hit an error and couldn't be shown.</p>
        <button type="button" onClick={reload}>
          Reload the page
        </button>
      </div>
    );
  }
}
