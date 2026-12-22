'use strict';

const { createApp } = require('./app');

const port = Number(process.env.PORT || 3000);
const { app, db } = createApp();

const server = app.listen(port, process.env.HOST || '127.0.0.1', () => {
  const address = server.address();
  console.log(`relay listening on http://localhost:${address.port}`);
});

function shutdown(signal) {
  console.log(`relay: ${signal}, closing`);
  if (typeof app.locals.closeSse === 'function') app.locals.closeSse();
  server.close(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
