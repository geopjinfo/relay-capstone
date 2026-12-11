import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportConsoleError } from '../app/error-reporting.js';
import { buttonClass } from './button.js';
import { EmptyState } from './empty-state.js';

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
        <EmptyState
          title="Page error"
          art="THIS PAGE STOPPED"
          action={
            <button type="button" onClick={reload} className={buttonClass('secondary')}>
              Reload the page
            </button>
          }
        >
          <p className="m-0">This page hit an error and couldn't be shown.</p>
        </EmptyState>
      </div>
    );
  }
}
