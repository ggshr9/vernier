import { loadConfig } from './config.js';
import { createRuntime } from './runtime.js';

const config = loadConfig();
const { app } = createRuntime(config);
app.listen({ port: config.port, host: config.host }).then(() => {
  console.log(`caliper server listening on ${config.publicBaseUrl}`);
});
