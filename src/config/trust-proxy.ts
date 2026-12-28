// Convierte TRUST_PROXY al valor que acepta `trust proxy` de Express: 'false' (defecto),
// 'true', un número de saltos o una lista de IP/CIDR separada por comas.
export function parseTrustProxy(raw: string | undefined): boolean | number | string {
  const value = (raw ?? '').trim();
  if (!value || value.toLowerCase() === 'false') return false;
  if (value.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}
