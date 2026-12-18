// lib/env.mjs - load private settings, then keep the old names working.
//
// The project was HydroChat, then IRQSci, and is now HydroInquire. Shells,
// scripts and notes still set the old prefixes. Every reader in the code asks
// for HYDROINQUIRE_* only; this copies each old name across once, at load,
// when the new one is not already set (IRQSCI_* wins over HYDROCHAT_*). Import
// it for its side effect from any module that reads a HYDROINQUIRE_* variable
// -- ES modules evaluate their imports first, so the copy is in place before
// that module's own top-level reads.

import { readFileSync } from 'node:fs';

export function loadDotEnv(path = new URL('../.env', import.meta.url)) {
  let contents;
  try { contents = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  for (const line of contents.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, name, raw] = match;
    if (process.env[name] !== undefined) continue;
    const value = raw.trim();
    process.env[name] = value.startsWith('"') && value.endsWith('"')
      ? value.slice(1, -1) : value;
  }
}

loadDotEnv();

const NEW = 'HYDROINQUIRE_';
const OLD = ['IRQSCI_', 'HYDROCHAT_'];

for (const prefix of OLD) {
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith(prefix)) continue;
    const renamed = NEW + name.slice(prefix.length);
    if (process.env[renamed] === undefined) process.env[renamed] = value;
  }
}
