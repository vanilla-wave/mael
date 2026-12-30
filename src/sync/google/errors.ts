// Drive answers with a JSON error body whose `errors[].reason` says what went wrong.
// https://developers.google.com/workspace/drive/api/guides/handle-errors
import { CloudError } from '../provider';

const RATE = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'sharingRateLimitExceeded', 'dailyLimitExceeded']);
const FULL = new Set(['storageQuotaExceeded', 'activeItemCreationLimitExceeded']);

type Detail = { reason?: unknown; location?: unknown };

/** Seconds from a Retry-After header: either a number of seconds or an HTTP date. */
export function retryAfterSeconds(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

function kindOf(status: number, reasons: string[], pageToken: boolean): CloudError['kind'] {
  if (status === 401) return 'auth';
  if (status === 404) return 'missing';
  if (status === 429) return 'rate';
  // Rate limits and refusals share 403; only the reason tells them apart.
  if (status === 403) {
    if (reasons.some((r) => RATE.has(r))) return 'rate';
    if (reasons.some((r) => FULL.has(r))) return 'full';
    return 'other';
  }
  // A rejected page token is not documented; Google APIs report it as an invalid parameter.
  if (status === 400 && pageToken) return 'cursor';
  // The guide asks to retry 5xx with exponential backoff, the same as rate limits.
  if (status >= 500) return 'rate';
  return 'other';
}

/** Builds a CloudError from a failed response. Reads only the status, Retry-After and reasons. */
export async function driveError(response: Response): Promise<CloudError> {
  let details: Detail[] = [];
  try {
    const body = (await response.json()) as { error?: { errors?: unknown; details?: unknown } } | null;
    const error = body?.error;
    for (const list of [error?.errors, error?.details]) {
      if (Array.isArray(list)) details = details.concat(list.filter((d) => d && typeof d === 'object'));
    }
  } catch {}
  // Reasons are short identifiers; anything else is dropped rather than echoed into a message.
  const reasons = details
    .map((d) => d.reason)
    .filter((r): r is string => typeof r === 'string' && /^[A-Za-z_]{1,64}$/.test(r));
  const pageToken = details.some((d) => d.location === 'pageToken');
  const kind = kindOf(response.status, reasons, pageToken);
  const retryAfter = retryAfterSeconds(response.headers.get('retry-after'), Date.now());
  const why = reasons.length ? ' (' + [...new Set(reasons)].join(', ') + ')' : '';
  return new CloudError(kind, `Google Drive answered ${response.status}${why}`, retryAfter);
}
