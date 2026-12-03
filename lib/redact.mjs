/**
 * Credential redaction for traces before they are stored or sent to a model.
 *
 * History and file content are untrusted input; so is our own log corpus, which
 * routinely contains `Authorization:` headers, tokens pasted into a terminal, and
 * env dumps. We redact SHAPES (not exact secret values) so the redactor keeps
 * working when a new key is issued, and we count hits instead of logging the match
 * — a redaction log that quotes the secret is not a redaction.
 * @module dsh-learning/lib/redact
 */

const RULES = [
  // Provider key shapes we have seen in this codebase's environment.
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-'],
  [/\bsk-sp-[A-Za-z0-9._-]{8,}\b/g, 'sk-sp-'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, 'gh_'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, 'xox'],
  // Bearer / Basic credentials in headers or curl commands.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, '$1'],
  // Assignments: NAME_API_KEY=..., TOKEN: "...", password=...
  [
    /\b([A-Za-z0-9_]*?(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY))\b\s*[:=]\s*("[^"\n]{8,}"|'[^'\n]{8,}'|[^\s"',;]{8,})/g,
    '$1=',
  ],
  // Opaque mixed-case tokens: Feishu app secrets, base64 blobs, API gateways.
  // Requires >=28 chars AND both cases AND a digit so file names, camelCase
  // identifiers, hex hashes (lowercase) and UUIDs (dashes) stay intact.
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{28,}(?![A-Za-z0-9_-])/g, 'MIXED'],
  // PEM blocks.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, 'PRIVATE_KEY_BLOCK'],
];

/**
 * @param {string} text
 * @returns {{text: string, hits: number}}
 */
export function redact(text) {
  let out = String(text ?? '');
  let hits = 0;
  for (const [re, label] of RULES) {
    out = out.replace(re, (...args) => {
      hits += 1;
      // Keep the structural hint ("sk-", "Bearer", "NAME_API_KEY=") so a reader
      // can tell WHAT was removed without learning WHAT it was.
      return label.includes('$1') ? label.replace('$1', args[1] ?? '') + '[REDACTED]' : `${label}[REDACTED]`;
    });
  }
  return { text: out, hits };
}