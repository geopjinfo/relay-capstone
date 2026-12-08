import { reportConsoleError } from './error-reporting.js';

/** Logs what escapes React to the browser console, and reports it through the api (REQ-474). */
export function installGlobalErrorLogging(target: Window): () => void {
  const onRejection = (event: PromiseRejectionEvent): void => {
    console.error('unhandled promise rejection in the console', event.reason);
    reportConsoleError('rejection', event.reason);
  };
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
