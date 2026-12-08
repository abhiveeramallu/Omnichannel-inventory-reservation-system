import { Component, type ReactNode } from "react";

/**
 * Last line of defence: a render error shows a message with working links
 * instead of an empty page. App keys it by route, so moving to another page
 * starts with a fresh boundary.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("Page failed to render", error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="store-main" role="alert">
        <h1>This page could not be shown</h1>
        <p className="muted">{this.state.error.message}</p>
        <p>
          <a href="#/shop">Go to the shop</a> · <a href="#/ops/overview">Operations console</a> ·{" "}
          <a href={window.location.hash} onClick={() => window.location.reload()}>Reload</a>
        </p>
      </main>
    );
  }
}
