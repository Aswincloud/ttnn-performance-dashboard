import React from 'react';

// Keys this dashboard writes to localStorage (see PREFS_PREFIX in
// PerformanceTable and the combo / theme keys in App).
const PREFS_PREFIX = 'ttnn-dash:';

// Last line of defence: without a boundary, any exception thrown while
// rendering unmounts the whole React tree and leaves a blank page with no way
// out. This shows what happened and offers the two things that usually fix it:
// a reload, or a reload with the saved view preferences cleared (a preference
// written by an older version is the classic cause of a crash on every visit).
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Dashboard crashed while rendering:', error, info?.componentStack);
  }

  resetAndReload = () => {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith(PREFS_PREFIX)) keys.push(key);
      }
      keys.forEach((key) => localStorage.removeItem(key));
    } catch {
      // Storage unavailable: nothing saved, so nothing to clear.
    }
    window.location.reload();
  };

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-50 via-blue-50 to-indigo-100 dark:from-slate-900 dark:via-gray-900 dark:to-indigo-950 flex items-center justify-center p-4">
        <div role="alert" className="glass-card max-w-md text-center">
          <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 mb-3">Something went wrong</h1>
          <p className="text-gray-600 dark:text-gray-400 mb-2">
            The dashboard hit an unexpected error and could not be displayed.
          </p>
          <p className="text-xs font-mono text-gray-500 dark:text-gray-400 break-words mb-6">
            {String(this.state.error?.message || this.state.error)}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
              Reload
            </button>
            <button type="button" className="btn-secondary" onClick={this.resetAndReload}>
              Reset saved view and reload
            </button>
          </div>
          <p className="mt-6 text-xs text-gray-500 dark:text-gray-400">
            Still broken?{' '}
            <a
              className="underline"
              href="https://github.com/Aswincloud/ttnn-performance-dashboard/issues/new/choose"
              target="_blank"
              rel="noopener noreferrer"
            >
              Report it on GitHub
            </a>
            .
          </p>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
