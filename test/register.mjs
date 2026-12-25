// Lets the modules import 'sdk' and 'sdk/db' outside the platform: both go to the stand-in.
import { register } from 'node:module';
const fake = new URL('./fake-sdk.mjs', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(
  `export const resolve = (s, c, next) => s === 'sdk' || s === 'sdk/db' ? { url: ${JSON.stringify(fake)}, shortCircuit: true } : next(s, c);`));
