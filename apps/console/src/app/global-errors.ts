/** Logs what escapes React to the browser console; there is no third-party reporting (SAD 5.7). */
export function installGlobalErrorLogging(target: Window): () => void {
  const onRejection = (event: PromiseRejectionEvent): void => {
    console.error('unhandled promise rejection in the console', event.reason);
  };
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
