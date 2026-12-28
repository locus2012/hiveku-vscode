/**
 * Which files Hiveku leaves out of a download because they hold a key. This
 * follows Hiveku's own rule for files that are not text.
 *
 * Only for the files Hiveku's status answer passes over. It names the text
 * files a download leaves out (hivekuApi.ts left_out_of_download) and skips
 * every file that is not text, so nothing tells this folder that a missing
 * certs/app.p12 never came. Where the status answer speaks, it decides.
 */

import { foldName } from './diskNames';

const KEY_FILE_EXTENSION = /\.(pem|key|p12|pfx|jks|keystore|ppk)$/;
const SSH_KEY_NAME = /^id_(rsa|ed25519|ecdsa|dsa)/;
const CREDENTIAL_FILE_NAMES = new Set(['.netrc', '.git-credentials', '.pgpass']);
const CREDENTIAL_JSON = /^(credentials|service[-_]?account[^/]*)\.json$/;
const PRIVATE_KEY_PEM = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY( BLOCK)?-----/i;
const HIVEKU_KEY = /\b(?:hvk|olp)_[0-9a-f]{64}\b/i;

/** Whether the file is named like a private key, a keystore or a credentials file. */
export function isKeyFileName(rel: string): boolean {
  const segments = rel
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => foldName(s).replace(/[ .]+$/, ''))
    .filter(Boolean);
  const name = segments[segments.length - 1];
  if (!name) return false;
  if (segments.slice(0, -1).includes('.ssh')) return true;
  if (segments[segments.length - 2] === '.aws' && name === 'credentials') return true;
  return KEY_FILE_EXTENSION.test(name) || SSH_KEY_NAME.test(name) || CREDENTIAL_FILE_NAMES.has(name) || CREDENTIAL_JSON.test(name);
}

/** Whether Hiveku's download leaves out this file, which is not text, as one that holds a key. */
export function isKeyFile(rel: string, bytes: Buffer): boolean {
  if (isKeyFileName(rel)) return true;
  const text = bytes.toString('latin1');
  return PRIVATE_KEY_PEM.test(text) || HIVEKU_KEY.test(text);
}
