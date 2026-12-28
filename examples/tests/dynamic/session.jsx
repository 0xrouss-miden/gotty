import React from 'react';
import { createRoot } from 'react-dom/client';
import { newMetrics, Session } from '../../../demo/src/ui/session';
import styles from '../../../demo/src/styles.css?inline';
import { updateUser, user } from './host.mjs';

// This fixture has a JS entry, so Vite does not generate a stylesheet link.
// Load the demo layout before the first render, including after reloads.
const style = document.createElement('style');
style.textContent = styles;
document.head.append(style);

const deviceRequired = new URLSearchParams(location.search).has('device');
const root = createRoot(document.getElementById('root'));
const metrics = window.signing.metrics = newMetrics();
function render(current) {
  root.render(<Session key={current.id} user={current} initialMetrics={metrics}
    deviceRequired={deviceRequired || !!current.deviceRequired} onLogout={() => {}} />);
}
window.signing.updateUser = changes => render(updateUser(changes));
render(user);
