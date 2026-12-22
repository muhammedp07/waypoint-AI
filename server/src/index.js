import { config } from './config.js';
import { createApp } from './app.js';
import { startRetention } from './db/retention.js';

createApp().listen(config.PORT, () => {
  console.log(`API listening on http://localhost:${config.PORT}`);
});

// Purge expired sessions and old eval events now and every 24h.
startRetention();
