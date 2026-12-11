// Signed documents use sorted JSON object keys, unchanged arrays and UTF-8.
// JSON numbers in the signed schema are safe integers. Financial values are strings.
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw Error('Invalid signed number');
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw Error('Non-JSON value');
  return encoded;
}
const utf8 = value => new TextEncoder().encode(canonical(value));
export function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
const decode = value => Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')), x => x.charCodeAt(0));
export async function hashDocument(value) {
  const digest = await crypto.subtle.digest('SHA-256', utf8(value));
  return '0x' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
}
export async function signReceipt(unsigned, privateKey, publicKey) {
  const raw = typeof publicKey === 'string' ? publicKey : base64url(await crypto.subtle.exportKey('raw', publicKey));
  const body = {...unsigned, signatureAlgorithm:'Ed25519', publicKey:raw};
  return {...body, signature:base64url(await crypto.subtle.sign('Ed25519', privateKey, utf8(body)))};
}
export async function verifyReceipt(receipt, trustedPublicKey) {
  try {
    const {signature, ...body} = receipt;
    if (body.publicKey !== trustedPublicKey || body.signatureAlgorithm !== 'Ed25519' ||
        body.chainId !== 8453 || await hashDocument(body.request) !== body.requestHash) return false;
    const key = await crypto.subtle.importKey('raw',decode(trustedPublicKey),'Ed25519',false,['verify']);
    return await crypto.subtle.verify('Ed25519',key,decode(signature),utf8(body));
  } catch { return false; }
}
