import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  title?: string;
  onRetry?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  isChunkError: boolean;
}

function isChunkLoadError(error: Error | null | undefined): boolean {
  const msg = String(error?.message || '').toLowerCase();
  return (
    error?.name === 'ChunkLoadError' ||
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('importing a module script failed') ||
    msg.includes('loading chunk') ||
    msg.includes('loading css chunk')
  );
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '', isChunkError: false };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering error occurred.',
      isChunkError: isChunkLoadError(error),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('Application ErrorBoundary caught:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-[60vh] bg-[#F8FAFC] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-8 max-w-md w-full border border-[#E4EAF1] shadow-soft-xl text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h2 className="text-lg font-extrabold text-[#172033]">
              {this.props.title || (this.state.isChunkError ? 'Page failed to load' : 'Something went wrong')}
            </h2>
            <p className="text-xs text-[#667085] break-words">
              {this.state.isChunkError
                ? 'A network interruption or new deployment prevented loading this page. Try again or reload the application.'
                : this.state.errorMessage}
            </p>
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  this.props.onRetry?.();
                  this.setState({ hasError: false, errorMessage: '', isChunkError: false });
                }}
                className="px-4 py-2.5 rounded-xl font-bold text-xs text-[#123B66] bg-[#EFF4FA] hover:bg-[#E2ECF7] inline-flex items-center gap-2"
              >
                <span>Try Again</span>
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-5 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] inline-flex items-center gap-2"
              >
                <RotateCcw className="w-4 h-4 text-[#F5C542]" />
                <span>Reload Application</span>
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
