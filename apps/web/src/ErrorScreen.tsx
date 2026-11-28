// A page that crashes while drawing shows this instead of a blank screen: what happened, "Try again" (draws the page
// again) and "Reload" (fetches everything again). It never changes or retries anything with money: payments are
// signed on the approve page, not here. The error is logged to the browser console only.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { BrandMark } from "./visuals.tsx";

interface State {
  failed: boolean;
}

export class ErrorScreen extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Passround page error", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="gate" role="alert">
        <BrandMark size={44} />
        <div className="error-screen">
          <h1>Something went wrong on this page</h1>
          <p className="muted">Your wallet and your money are safe: nothing was sent. Try again, or reload the page.</p>
          <div className="error-actions">
            <button className="btn primary" onClick={() => this.setState({ failed: false })}>
              Try again
            </button>
            <button className="btn" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}
