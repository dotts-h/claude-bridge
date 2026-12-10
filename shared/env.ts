import fs from 'node:fs';

export function loadDotEnv(file = '.env'): void {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

export function requireToken(name: string): string {
  const value = process.env[name];
  if (!value || value.length < 24) {
    console.error(`${name} must be set to a random string of at least 24 characters`);
    process.exit(1);
  }
  return value;
}
