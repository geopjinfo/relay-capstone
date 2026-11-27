import { Component, type ErrorInfo, type ReactNode } from 'react';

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

  // No third-party reporting (SAD 5.7): the browser console is where this goes.
  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('console page failed to render', error, info.componentStack);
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
