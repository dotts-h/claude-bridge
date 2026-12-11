import fs from 'node:fs';
import { parseArgs, type ParseArgsConfig } from 'node:util';

export function cliArgs<T extends NonNullable<ParseArgsConfig['options']>>(options: T) {
  try {
    return parseArgs({ options, strict: true, allowPositionals: false }).values;
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
}

export function loadDotEnv(file?: string): void {
  if (file === undefined) {
    if (fs.existsSync('.env')) process.loadEnvFile('.env');
    return;
  }
  if (!fs.existsSync(file)) {
    console.error(`env file not found: ${file}`);
    process.exit(1);
  }
  process.loadEnvFile(file);
}

export function requireToken(name: string): string {
  const value = process.env[name];
  if (!value || value.length < 24) {
    console.error(`${name} must be set to a random string of at least 24 characters`);
    process.exit(1);
  }
  return value;
}
