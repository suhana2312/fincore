import fs from 'node:fs';
import path from 'node:path';
import { buildOpenApiSpec } from '../openapi';

const outPath = path.resolve(__dirname, '../../../../docs/openapi.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(buildOpenApiSpec('http://localhost:4000'), null, 2));
console.log(`Exported OpenAPI 3.1 contract to ${outPath}`);
