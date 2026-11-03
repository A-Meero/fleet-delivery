'use strict';
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const cfg = loadConfig();
const { app } = createApp(cfg);
app.listen(cfg.port, cfg.host, () => console.log(`${new Date().toISOString()} Fleet Delivery listening on ${cfg.host}:${cfg.port} (tz ${cfg.timezone})`));
