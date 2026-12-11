export const at = id => document.getElementById(id);
export const site = name => new URL(name, import.meta.url);
export const integer = value => Number(value).toLocaleString('en-US');
export function utc(value) {
  if (!value) return 'Unknown';
  const instant = new Date(value);
  return Number.isFinite(+instant) ? instant.toISOString().slice(0, 19).replace('T', ' ') + ' UTC' : 'Unknown';
}
export function element(tag, value, className) {
  const item = document.createElement(tag);
  if (value !== undefined && value !== null) item.textContent = String(value);
  if (className) item.className = className;
  return item;
}
export async function json(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + new URL(url, location.href).pathname);
  return response.json();
}
export async function hasWorker() {
  const response = await fetch(site('./'), {method: 'HEAD', cache: 'no-store'});
  return response.ok && response.headers.get('X-B20-Runtime') === 'worker';
}
export function abbreviate(value) {
  return typeof value === 'string' && value.length > 20 ? value.slice(0, 10) + '…' + value.slice(-8) : value;
}
export function definition(dl, name, value) {
  const dd = element('dd');
  if (value instanceof Node) dd.append(value);
  else dd.textContent = value ?? 'Unknown';
  dl.append(element('dt', name), dd);
}
export function explorer(kind, value) {
  if ((kind === 'address' && /^0x[0-9a-fA-F]{40}$/.test(value)) ||
      (kind === 'tx' && /^0x[0-9a-fA-F]{64}$/.test(value)) ||
      (kind === 'block' && /^\d+$/.test(value))) {
    return 'https://base.blockscout.com/' + kind + '/' + value;
  }
  throw new Error('Invalid explorer reference');
}
export function safeReceiptUrl(path) {
  const url = new URL(path, site('./'));
  if (url.origin !== location.origin || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Receipt URL must be served by this origin');
  }
  return url;
}
export function showError(error) {
  at('error').hidden = false;
  at('error').textContent = 'Evidence could not be read. ' + error.message;
}
