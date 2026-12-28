import { access, copyFile } from 'node:fs/promises';
try {
  await access('.env');
  console.log('.env already exists; leaving it unchanged.');
} catch {
  await copyFile('.env.example', '.env');
  console.log('Created .env from .env.example. DRY_RUN defaults to true.');
}
