/**
 * Fly TLS certificates for custom domains — the REST certificates resource.
 *
 * PORTED OFF GRAPHQL. This module used to POST hand-written mutations to
 * `api.fly.io/graphql` (`addCertificate(appId:)`, `app(name:){certificate}`).
 * Two things were wrong with that beyond it being the legacy API:
 *
 *   1. The GraphQL response is `{configured, clientStatus, hostname}` and nothing
 *      more, so a certificate stuck in validation was indistinguishable from one
 *      about to issue — the customer got "not configured yet" forever with no
 *      instruction. The REST resource returns `dns_requirements` and
 *      `validation`, which name the exact records that are missing, including
 *      the `_fly-ownership` TXT that has no GraphQL equivalent at all.
 *   2. It carried its own bespoke `fetch`, timeout and error parsing, duplicating
 *      what `services/fly/flaps-client.ts` already does properly — including
 *      Fly's per-object rate limiting (~1 r/s, burst 3), which this path hit
 *      unprotected every time the domains list lazily reconciled several rows.
 *
 * So the transport is now the shared flaps client and the shape of the answer is
 * unchanged: `FlyCertResponse` is still what `nextCertAction` consumes, extended
 * additively with the ownership fields. Existing callers do not change.
 *
 * TOKEN: `FLY_API_TOKEN` stays the primary credential so no deployment has to be
 * reconfigured for this port; `FLY_MACHINES_ORG_TOKEN` is accepted as a fallback
 * because it is the same class of org-scoped credential and a deployment that has
 * configured published-app hosting has already set it.
 */

import type { FlyCertResponse } from '@pagespace/lib/canvas/cert-action';
import type { FlyOwnershipRequirement } from '@pagespace/lib/validators/fly-ownership';
import {
  checkCertificate,
  deleteCertificate,
  getCertificate as getFlyCertificate,
  requestAcmeCertificate,
  FlapsError,
  type FlapsTransport,
  type FlyCertificate,
} from '@pagespace/lib/services/fly/flaps-client';

/** The per-certificate status Fly gives an issued certificate. */
const CERT_ENTRY_ACTIVE = 'active';

/**
 * Hostname-level statuses that mean "a certificate is issued". The live REST
 * API answers `'Ready'`; `'active'` is accepted too because it is the
 * documented value and what the per-certificate entries carry.
 */
const HOSTNAME_ISSUED_STATUSES = new Set(['ready', 'active']);

/**
 * Whether Fly has actually ISSUED a certificate for this hostname.
 *
 * The real response (`GET /v1/apps/{app}/certificates/{hostname}`) for an issued
 * cert is `{status: 'Ready', configured: true, certificates: [{status: 'active'}]}`.
 * This used to compare the hostname-level `status` to `'active'`, which the live
 * API never returns there — so reconcile never marked a domain active and every
 * custom domain sat in `provisioning` forever.
 *
 * Either signal suffices: an issued per-certificate entry, or a hostname-level
 * status of Ready/active (case-insensitive, since the two levels disagree on
 * case). Still NOT keyed off the `configured` boolean, which reflects DNS and
 * can be true for minutes before a certificate exists.
 */
export function isCertificateIssued(cert: FlyCertificate): boolean {
  const entries = Array.isArray(cert.certificates) ? cert.certificates : [];
  if (entries.some(
    (entry) => typeof entry?.status === 'string' && entry.status.toLowerCase() === CERT_ENTRY_ACTIVE,
  )) return true;
  return typeof cert.status === 'string' && HOSTNAME_ISSUED_STATUSES.has(cert.status.toLowerCase());
}

function resolveToken(): string {
  return process.env.FLY_API_TOKEN || process.env.FLY_MACHINES_ORG_TOKEN || '';
}

/**
 * Whether a Fly credential is configured at all.
 *
 * Exported because callers gate on it BEFORE doing cert work — the lazy
 * reconcile and the "Check SSL" route both bail early when Fly is unconfigured,
 * rather than marking a healthy domain failed. Those checks must ask the same
 * question {@link resolveToken} answers: they used to test `FLY_API_TOKEN`
 * directly, which made the `FLY_MACHINES_ORG_TOKEN` fallback unreachable in
 * exactly the published-app deployment that configures only that one.
 */
export function hasFlyCertCredential(): boolean {
  return resolveToken().length > 0;
}

/**
 * The transport, or null when no credential is configured.
 *
 * Null rather than an empty-token transport: an unauthenticated request to Fly
 * would spend the retry budget on three guaranteed 401s before reporting a
 * failure that was knowable before the first one.
 */
function transportOrNull(): FlapsTransport | null {
  const token = resolveToken();
  return token ? { token } : null;
}

/**
 * The message for "Fly is not configured at all".
 *
 * Names BOTH variables, because {@link resolveToken} accepts either and the
 * message is read by an operator deciding which one to set. Naming only
 * `FLY_API_TOKEN` — as this did — tells someone debugging a leaked certificate
 * charge on a published-app deployment, which configures only
 * `FLY_MACHINES_ORG_TOKEN`, that the variable they set was not the missing
 * piece. Stated once so the two call sites cannot drift back apart.
 */
const NO_CREDENTIAL_ERROR =
  'Neither FLY_API_TOKEN nor FLY_MACHINES_ORG_TOKEN is configured';

const NO_TOKEN: FlyCertResponse = {
  ok: false,
  error: NO_CREDENTIAL_ERROR,
};

/** Normalize Fly's ownership requirement, dropping a half-populated one. */
export function ownershipRequirementOf(cert: FlyCertificate): FlyOwnershipRequirement | null {
  const ownership = cert.dns_requirements?.ownership;
  if (!ownership) return null;
  const name = typeof ownership.name === 'string' ? ownership.name : '';
  const appValue = typeof ownership.app_value === 'string' ? ownership.app_value : '';
  const orgValue = typeof ownership.org_value === 'string' ? ownership.org_value : '';
  // A requirement with no name and no value names nothing the customer can act
  // on; reporting it would produce an instruction with blanks in it.
  if (!name || (!appValue && !orgValue)) return null;
  return { name, appValue, orgValue };
}

/** Map a Fly certificate onto the response shape `nextCertAction` consumes. */
function certToResponse(cert: FlyCertificate | null): FlyCertResponse {
  if (!cert) return { ok: false, error: 'Fly did not return a certificate' };
  return {
    ok: true,
    // Keyed off issuance, not the `configured` boolean: `configured` reflects
    // DNS configuration, and a hostname can be correctly configured for minutes
    // before a certificate is actually issued.
    configured: isCertificateIssued(cert),
    status: typeof cert.status === 'string' ? cert.status : undefined,
    ownership: ownershipRequirementOf(cert),
    ownershipTxtConfigured: cert.validation?.ownership_txt_configured === true,
  };
}

/** Turn a thrown Flaps failure into the module's error response. */
function toErrorResponse(err: unknown): FlyCertResponse {
  if (err instanceof FlapsError) return { ok: false, error: err.message };
  return { ok: false, error: err instanceof Error ? err.message : 'Unknown Fly API error' };
}

/**
 * Ensure a certificate exists for `hostname` on `appName`, and report its state.
 *
 * READS BEFORE IT WRITES, which the GraphQL version could not do cheaply: a GET
 * that finds an existing certificate returns its full validation state without
 * asking Fly to request anything, so the poll cycle this function serves (the
 * domains-list lazy reconcile calls it on every load) stops being a stream of
 * mutations. Only a hostname Fly has never seen reaches the ACME request.
 *
 * Idempotent either way — `requestAcmeCertificate` resolves an "already exists"
 * race back to the existing certificate — so concurrent reconciles converge.
 */
export async function addCertificate(appName: string, hostname: string): Promise<FlyCertResponse> {
  const transport = transportOrNull();
  if (!transport) return NO_TOKEN;
  try {
    const existing = await getFlyCertificate(transport, appName, hostname);
    if (existing) return certToResponse(existing);
    return certToResponse(await requestAcmeCertificate(transport, appName, hostname));
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * Ask Fly to RE-READ the hostname's DNS and re-evaluate validation.
 *
 * The endpoint behind "the customer says they added the record". Without it, a
 * hostname whose DNS was fixed sits at Fly's own polling cadence; with it, the
 * settings UI's "Check SSL" actually checks.
 */
export async function recheckCertificate(appName: string, hostname: string): Promise<FlyCertResponse> {
  const transport = transportOrNull();
  if (!transport) return NO_TOKEN;
  try {
    return certToResponse(await checkCertificate(transport, appName, hostname));
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * Detach a hostname from the router app.
 *
 * Certificates bill per hostname ($0.10/mo beyond the first ten), so a domain
 * removed from a drive has to be removed from Fly too or it bills forever with
 * nothing in our database pointing at it. Idempotent: a hostname Fly does not
 * have is already in the desired state.
 */
export async function removeCertificate(
  appName: string,
  hostname: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const transport = transportOrNull();
  if (!transport) return { ok: false, error: NO_CREDENTIAL_ERROR };
  try {
    await deleteCertificate(transport, appName, hostname);
    return { ok: true };
  } catch (err) {
    const mapped = toErrorResponse(err);
    return mapped.ok ? { ok: true } : { ok: false, error: mapped.error };
  }
}
