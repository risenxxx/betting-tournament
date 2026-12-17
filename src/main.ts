import { createApp } from './app.ts';
import { Env, loadEnv } from './config.ts';

const config = loadEnv(Env);
const app = await createApp(config);
app.enableShutdownHooks();
await app.listen(config.PORT, '0.0.0.0');
