/** The Node-only part of src/instrumentation.ts. */
import http from 'node:http';
import { installBodyAdmission } from './lib/net/body-admission';

export function installOnHttpServers(): void {
  installBodyAdmission(http);
}
