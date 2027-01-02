export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const SECRET_PATH_RES = [
  /(^|\/)\.env(\..*)?$/, /\.(pem|key|p12|pfx|jks|keystore)$/i, /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.npmrc$/, /(^|\/)\.netrc$/, /(^|\/)credentials(\.json)?$/i, /(^|\/)service-account.*\.json$/i, /(^|\/)\.aws\//,
];

const SECRET_PATH_ALLOW = [/\.env\.example$/, /\.env\.sample$/, /\.env\.template$/];

export function isSecretPath(p) {
  const n = p.replace(/\\/g, '/');
  return !SECRET_PATH_ALLOW.some((r) => r.test(n)) && SECRET_PATH_RES.some((r) => r.test(n));
}

export function editTargets(toolInput) {
  const paths = Array.isArray(toolInput.paths) ? toolInput.paths : [];
  return [toolInput.file_path, toolInput.notebook_path, toolInput.path, ...paths].filter((x) => typeof x === 'string');
}

export function editContent(toolInput) {
  if (typeof toolInput.content === 'string') return toolInput.content;
  if (typeof toolInput.new_string === 'string') return toolInput.new_string;
  if (Array.isArray(toolInput.edits)) return toolInput.edits.map((e) => e.new_string || '').join('\n');
  if (typeof toolInput.new_source === 'string') return toolInput.new_source;
  return '';
}
