import React from 'react';
import { createRoot } from 'react-dom/client';
import { Session } from '../../../demo/src/ui/session';
import { user } from './host.mjs';

createRoot(document.getElementById('root')).render(<Session user={user} deviceRequired={false} onLogout={() => {}} />);
