import { Component } from 'react';

export const MAP_UNAVAILABLE_TEXT = 'Map unavailable — navigation still works in the side panel';

// Contains a map crash to the map area, so the side panel (planning, navigation, history) keeps working.
export default class MapErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error('[map] render error', error, info?.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <p className="map-fallback" role="status" data-testid="map-error">
        {MAP_UNAVAILABLE_TEXT}
      </p>
    );
  }
}
